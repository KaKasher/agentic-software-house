import { basename, resolve } from 'node:path';

import { canonicalJson, formatAction, toolFailed, toolResultText } from './request.mjs';

function safeAbort(session) {
  void Promise.resolve(session.abort()).catch(() => {});
}

function safeSteer(session, message) {
  void Promise.resolve(session.steer(message)).catch(() => {});
}

export class LoopGuard {
  constructor() {
    this.written = new Set();
    this.verificationRedirected = false;
    this.seenObservations = new Set();
    this.inspectedFiles = new Set();
    this.pendingArgs = new Map();
    this.noProgressTurns = 0;
    this.consecutiveErrorTurns = 0;
    this.turnsWithoutEdit = 0;
    this.loopRedirected = false;
    this.errorRedirected = false;
    this.stallRedirected = false;
    this.resetTurn();
  }

  resetTurn() {
    this.turnTools = 0;
    this.turnProgress = false;
    this.turnMutated = false;
    this.turnInspectedNewFile = false;
    this.turnSucceeded = false;
    this.turnRepeated = null;
    this.turnLastErrorTool = null;
    this.blockedVerification = false;
  }

  onTurnStart() {
    this.resetTurn();
  }

  onToolStart(event) {
    let args = event.args;
    if (event.toolName === 'ls' || (event.toolName === 'read' && typeof args?.path === 'string')) {
      args = { ...args, path: resolve(args?.path || '.') };
    }
    this.pendingArgs.set(event.toolCallId, args);
  }

  onToolEnd(event) {
    this.turnTools += 1;
    const args = this.pendingArgs.get(event.toolCallId);
    const canonicalArgs = canonicalJson(args);
    this.pendingArgs.delete(event.toolCallId);

    const isFileWrite = event.toolName === 'edit' || event.toolName === 'write';
    const failed = toolFailed(event);
    if (!failed) {
      this.turnSucceeded = true;
      if (isFileWrite) this.turnMutated = true;
      if (event.toolName === 'read' && args?.path && !this.inspectedFiles.has(args.path)) {
        this.inspectedFiles.add(args.path);
        this.turnInspectedNewFile = true;
      }
    } else {
      this.turnLastErrorTool = event.toolName;
    }

    if (!failed && isFileWrite) {
      if (args?.path) this.written.add(resolve(args.path));
      this.verificationRedirected = false;
      this.seenObservations.clear();
      this.turnProgress = true;
      return;
    }

    const result = toolResultText(event.result);
    if (failed && isFileWrite && args?.path && result.includes('Outside your assignment.')) {
      this.blockedVerification ||= /(?:^|[_.-])(tests?|verify|verification|sanity|smoke|check|sample|fixture)(?:[_.-]|$)|\.(json|csv)$/i.test(basename(args.path));
    }
    const key = JSON.stringify([event.toolName, canonicalArgs, Boolean(failed), result]);
    if (!this.seenObservations.has(key)) {
      this.seenObservations.add(key);
      this.turnProgress = true;
    } else {
      this.turnRepeated = formatAction(event.toolName, canonicalArgs);
    }
  }

  onTurnEnd(status, request, session, emit) {
    if (request.reviewer_tests && this.blockedVerification
        && request.owned_files.every(path => this.written.has(resolve(path)))) {
      // Hand the implementation to the normal review gates. This is never approval.
      if (this.verificationRedirected) {
        status.review_ready = true;
        emit({ type: 'review_handoff', turn: status.turns });
        safeAbort(session);
      } else {
        this.verificationRedirected = true;
        status.loop_redirects += 1;
        emit({ type: 'verification_redirect', turn: status.turns });
        safeSteer(session, 'The reviewer runs all checks. Stop creating verification files. '
          + 'If implementation is complete, reply now with a brief summary. Otherwise finish only the assigned code.');
      }
      this.resetTurn();
      return;
    }
    if (this.turnTools === 0) {
      this.resetTurn();
      return;
    }

    if (this.turnProgress) {
      this.noProgressTurns = 0;
      this.loopRedirected = false;
    } else {
      this.noProgressTurns += 1;
    }

    if (this.turnSucceeded) {
      this.consecutiveErrorTurns = 0;
      this.errorRedirected = false;
    } else {
      this.consecutiveErrorTurns += 1;
    }

    if (this.turnMutated || this.turnInspectedNewFile) {
      this.turnsWithoutEdit = 0;
      this.stallRedirected = false;
    } else {
      this.turnsWithoutEdit += 1;
    }

    if (this.noProgressTurns >= request.loop_abort_after) {
      this.#handoff(
        status,
        session,
        emit,
        `Repeated ${this.turnRepeated ?? 'identical tool calls'} for ${this.noProgressTurns} turns without progress`,
      );
    } else if (this.consecutiveErrorTurns >= request.error_abort_after) {
      this.#handoff(
        status,
        session,
        emit,
        `Stuck: ${this.consecutiveErrorTurns} consecutive turns of failing tool calls (${this.turnLastErrorTool ?? 'tool'})`,
      );
    } else if (this.turnsWithoutEdit >= request.stall_abort_after) {
      this.#handoff(
        status,
        session,
        emit,
        `Stuck: ${this.turnsWithoutEdit} consecutive turns without editing any files`,
      );
    } else if (!this.loopRedirected && this.noProgressTurns >= request.loop_redirect_after) {
      this.loopRedirected = true;
      status.loop_redirects += 1;
      emit({ type: 'loop_redirect', turn: status.turns, no_progress_turns: this.noProgressTurns });
      safeSteer(
        session,
        `You repeated ${this.turnRepeated ?? 'the same tool call'} for ${this.noProgressTurns} turns without new observations or edits. `
        + 'Stop repeating identical tool calls; either make a concrete edit/write or reply with a concise blocker handoff.',
      );
    } else if (!this.errorRedirected && this.consecutiveErrorTurns >= request.error_redirect_after) {
      this.errorRedirected = true;
      status.loop_redirects += 1;
      emit({ type: 'loop_redirect', turn: status.turns, consecutive_error_turns: this.consecutiveErrorTurns });
      safeSteer(
        session,
        this.turnLastErrorTool === 'edit'
          ? 'Your edit calls failed repeatedly. Use read to check the exact file contents or use write to rewrite the file cleanly, or reply with a concise blocker handoff.'
          : `Tool calls failed for ${this.consecutiveErrorTurns} consecutive turns. Stop retrying invalid paths or arguments; work only inside the current worktree or reply with a concise blocker handoff.`,
      );
    } else if (!this.stallRedirected && this.turnsWithoutEdit >= request.stall_redirect_after) {
      this.stallRedirected = true;
      status.loop_redirects += 1;
      emit({ type: 'loop_redirect', turn: status.turns, turns_without_edit: this.turnsWithoutEdit });
      safeSteer(
        session,
        `You have spent ${this.turnsWithoutEdit} turns exploring or running commands without editing any files. `
        + 'Start implementing your changes with write or edit in the current directory, or reply with a concise blocker handoff.',
      );
    }

    this.resetTurn();
  }

  #handoff(status, session, emit, reason) {
    status.handoff = reason;
    emit({ type: 'loop_handoff', turn: status.turns, reason });
    safeAbort(session);
  }

  checkMaxTurns(status, request, lastMessage, session) {
    const content = lastMessage?.content;
    const requestedTools = lastMessage?.stopReason === 'toolUse'
      || (Array.isArray(content) && content.some((part) => part?.type === 'toolCall'));
    if (status.turns >= request.max_turns && requestedTools) {
      safeAbort(session);
      return true;
    }
    return false;
  }
}
