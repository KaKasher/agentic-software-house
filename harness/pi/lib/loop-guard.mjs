import { canonicalJson, formatAction, toolResultText } from './request.mjs';

function safeAbort(session) {
  void Promise.resolve(session.abort()).catch(() => {});
}

function safeSteer(session, message) {
  void Promise.resolve(session.steer(message)).catch(() => {});
}

export class LoopGuard {
  constructor() {
    this.seenObservations = new Set();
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
    this.turnSucceeded = false;
    this.turnRepeated = null;
    this.turnLastErrorTool = null;
  }

  onTurnStart() {
    this.resetTurn();
  }

  onToolStart(event) {
    this.pendingArgs.set(event.toolCallId, event.args);
  }

  onToolEnd(event) {
    this.turnTools += 1;
    const canonicalArgs = canonicalJson(this.pendingArgs.get(event.toolCallId));
    this.pendingArgs.delete(event.toolCallId);

    const isFileWrite = event.toolName === 'edit' || event.toolName === 'write';
    if (!event.isError) {
      this.turnSucceeded = true;
      if (isFileWrite) this.turnMutated = true;
    } else {
      this.turnLastErrorTool = event.toolName;
    }

    if (!event.isError && isFileWrite) {
      this.seenObservations.clear();
      this.turnProgress = true;
      return;
    }

    const key = JSON.stringify([event.toolName, canonicalArgs, Boolean(event.isError), toolResultText(event.result)]);
    if (!this.seenObservations.has(key)) {
      this.seenObservations.add(key);
      this.turnProgress = true;
    } else {
      this.turnRepeated = formatAction(event.toolName, canonicalArgs);
    }
  }

  onTurnEnd(status, request, session, emit) {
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

    if (this.turnMutated) {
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
