import type { DerivedRunView, RunPlaybackState } from '../../types/backend';
import type { ColleagueProfile } from '../../types/studio';
import { formatTimeSec } from '../../utils/format';
import { formatTokens, renderFormattedText } from '../brainRenderer';
import { createAgentChip, createRunOutcomeBanner, createUsageStatBox, el } from '../dom';

export interface BoardTabContext {
  playback: RunPlaybackState | null;
  rosterById: ReadonlyMap<string, ColleagueProfile>;
  onOpenConsole: () => void;
  onSelectAgent: (agentId: string) => void;
}

export function renderBoardTab(
  container: HTMLElement,
  v: DerivedRunView,
  ctx: BoardTabContext
): void {
  const outcomeBanner = createRunOutcomeBanner(
    v.summary,
    'Run ended before completing.',
    ctx.onOpenConsole
  );
  if (outcomeBanner) {
    container.append(outcomeBanner);
  }

  // Summary & Usage
  const sumCard = el('div', 'studio-card');
  const sumHead = el('div', 'studio-card-head');
  const left = el('div', 'studio-card-title');
  const stTone =
    v.summary.success === true ? 'is-pass' : v.summary.success === false ? 'is-fail' : 'is-warn';
  left.append(
    el('span', `mono-badge ${stTone}`, v.summary.status),
    el('span', 'mono-badge', v.summary.backend),
    el('span', 'mono-badge', `Round ${ctx.playback?.round || v.summary.rounds || 0}`)
  );
  if (v.summary.personas !== null) {
    left.append(el('span', 'mono-badge', v.summary.personas ? 'Personas ON' : 'No Personas'));
  }
  sumHead.append(
    left,
    el('span', 'mono-badge', formatTimeSec(v.summary.seconds ?? ctx.playback?.durationSec ?? 0))
  );
  sumCard.append(sumHead);

  if (v.brief) {
    sumCard.append(el('p', 'studio-body-text', v.brief));
  }

  if (v.usage?.total) {
    const ug = el('div', 'usage-grid');
    ug.append(
      createUsageStatBox('Prompt Tok', formatTokens(v.usage.total.prompt_tokens)),
      createUsageStatBox('Compl Tok', formatTokens(v.usage.total.completion_tokens)),
      createUsageStatBox('Total Tok', formatTokens(v.usage.total.total_tokens))
    );
    sumCard.append(ug);

    const phaseEntries = Object.entries(v.usage.by_phase ?? {}).filter(
      ([, u]) => u.total_tokens > 0
    );
    const agentEntries = Object.entries(v.usage.by_agent ?? {}).filter(
      ([, u]) => u.total_tokens > 0
    );
    if (phaseEntries.length > 0 || agentEntries.length > 0) {
      const uDet = el('details', 'brain-block');
      const uSum = el('summary', 'brain-summary');
      uSum.append(
        el('span', undefined, 'Token Breakdown'),
        el('span', 'mono-badge', `${agentEntries.length} agents`)
      );
      const uBody = el('div', 'brain-text-prose');
      if (phaseEntries.length > 0) {
        const pRow = el('div', 'filter-strip');
        for (const [ph, u] of phaseEntries) {
          pRow.append(el('span', 'mono-badge', `${ph}: ${formatTokens(u.total_tokens)}`));
        }
        uBody.append(pRow);
      }
      if (agentEntries.length > 0) {
        const aRow = el('div', 'filter-strip');
        aRow.style.marginTop = '5px';
        for (const [aid, u] of agentEntries) {
          const name = ctx.rosterById.get(aid)?.shortName ?? aid;
          aRow.append(el('span', 'mono-badge is-info', `${name}: ${formatTokens(u.total_tokens)}`));
        }
        uBody.append(aRow);
      }
      uDet.append(uSum, uBody);
      sumCard.append(uDet);
    }
  }

  if (v.acceptanceCriteria.length > 0) {
    const det = el('details', 'brain-block');
    const sum = el('summary', 'brain-summary');
    sum.append(
      el('span', undefined, 'Acceptance Criteria'),
      el('span', 'mono-badge', String(v.acceptanceCriteria.length))
    );
    const ul = el('ul', 'studio-list-ul');
    ul.style.padding = '6px 10px 8px 24px';
    for (const crit of v.acceptanceCriteria) {
      ul.append(el('li', undefined, crit));
    }
    det.append(sum, ul);
    sumCard.append(det);
  }
  container.append(sumCard);

  // Tasks DAG
  for (const task of v.tasks) {
    const card = el('div', 'studio-card');
    const head = el('div', 'studio-card-head');
    const leftT = el('div', 'studio-card-title');
    const tone =
      task.status === 'approved' || task.status === 'committed'
        ? 'is-pass'
        : task.status === 'failed' || task.status === 'conflict'
          ? 'is-fail'
          : task.status === 'flagged'
            ? 'is-warn'
            : task.status === 'coding'
              ? 'is-info'
              : '';
    leftT.append(el('span', 'mono-badge', task.id), el('span', `mono-badge ${tone}`, task.status));
    if (task.owner) {
      const profile = ctx.rosterById.get(task.owner);
      leftT.append(
        createAgentChip(profile, profile?.shortName ?? task.owner, () =>
          ctx.onSelectAgent(task.owner!)
        )
      );
    }
    head.append(leftT);
    if (task.commit) {
      head.append(el('span', 'mono-badge', task.commit.slice(0, 7)));
    }
    card.append(head, el('p', 'studio-body-text', task.description));

    if (task.depends_on.length > 0) {
      card.append(el('div', 'mono-badge', `Deps: ${task.depends_on.join(', ')}`));
    }
    if (task.error) {
      const err = el('div', 'brain-block is-error');
      err.append(el('pre', 'brain-pre', task.error));
      card.append(err);
    }
    if (task.peerReview) {
      const pr = task.peerReview;
      const det = el('details', 'brain-block');
      if (!pr.approved) det.open = true;
      const revName = pr.reviewer_id
        ? (ctx.rosterById.get(pr.reviewer_id)?.shortName ?? pr.reviewer_id)
        : 'Peer';
      const prSum = el('summary', 'brain-summary');
      prSum.append(
        el('span', undefined, `Peer Review · ${revName}`),
        el('span', `mono-badge ${pr.approved ? 'is-pass' : 'is-warn'}`, pr.approved ? 'approved' : 'flagged')
      );
      const body = el('div', 'brain-text-prose');
      for (const comment of pr.comments) {
        renderFormattedText(body, comment);
      }
      for (const turn of pr.thread) {
        const tName = ctx.rosterById.get(turn.author)?.shortName ?? turn.author;
        const turnBox = el('div', 'peer-turn-row');
        turnBox.append(el('span', 'mono-badge', tName));
        renderFormattedText(turnBox, turn.text);
        body.append(turnBox);
      }
      det.append(prSum, body);
      card.append(det);
    }
    container.append(card);
  }

  // Acceptance Check Result
  if (v.checkResult) {
    const cCard = el('div', 'studio-card');
    const head = el('div', 'studio-card-head');
    head.append(
      el('span', 'studio-card-title', 'Acceptance Check'),
      el(
        'span',
        `mono-badge ${v.checkResult.passed ? 'is-pass' : 'is-fail'}`,
        v.checkResult.passed ? 'PASS' : `EXIT ${v.checkResult.returncode}`
      )
    );
    cCard.append(head);
    if (v.checkResult.command) {
      cCard.append(el('span', 'mono-badge', v.checkResult.command));
    }
    if (v.checkResult.output) {
      cCard.append(el('pre', 'brain-pre', v.checkResult.output));
    }
    container.append(cCard);
  }

  // Final Reviews
  for (const rev of v.finalReviews) {
    const rCard = el('div', 'studio-card');
    const head = el('div', 'studio-card-head');
    const rName = rev.reviewerId
      ? (ctx.rosterById.get(rev.reviewerId)?.name ?? rev.reviewerId)
      : 'Final Reviewer';
    head.append(
      el('span', 'studio-card-title', `${rName} · Round ${rev.round ?? '?'}`),
      el('span', `mono-badge ${rev.accepted ? 'is-pass' : 'is-fail'}`, rev.accepted ? 'ACCEPTED' : 'REJECTED')
    );
    rCard.append(head);
    for (const f of rev.findings) {
      rCard.append(el('p', 'studio-body-text', `[${f.task_id}] ${f.message}`));
    }
    container.append(rCard);
  }

  // Raw report.json
  if (v.report) {
    const repDet = el('details', 'brain-block');
    const repSum = el('summary', 'brain-summary');
    repSum.append(el('span', undefined, 'Raw report.json'), el('span', 'mono-badge', 'Inspect'));
    const repPre = el('pre', 'brain-pre');
    try {
      repPre.textContent = JSON.stringify(v.report, null, 2);
    } catch {
      repPre.textContent = String(v.report);
    }
    repDet.append(repSum, repPre);
    container.append(repDet);
  }
}
