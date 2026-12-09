import { canonicalJson } from './request.mjs';

export const OFFICE_TIMEOUT_MS = 30_000;

export function formatOfficeMessage(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return String(message);
  const author = message.author ?? message.from ?? 'unknown';
  const kind = message.kind ? ` (${message.kind})` : '';
  const text = message.text ?? message.content ?? message.body ?? canonicalJson(message);
  return `[${author}${kind}]: ${text}`;
}

export async function officeRequest(url, options, signal) {
  const timeout = AbortSignal.timeout(OFFICE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, { ...options, signal: combined });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Office request failed (${response.status}): ${body.slice(0, 200) || response.statusText}`);
  }
  return body ? JSON.parse(body) : {};
}

function extractInboxMessages(data) {
  if (Array.isArray(data?.messages)) return data.messages;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.unread)) return data.unread;
  return [];
}

export function officeTools(request) {
  const recipients = request.teammates.length
    ? `Colleague ID (${request.teammates.join(', ')}) or 'team'.`
    : "Colleague ID or 'team'.";
  const messagesUrl = `${request.office_url}/messages`;
  const inboxUrl = `${messagesUrl}?agent=${encodeURIComponent(request.agent_id)}`;

  return [
    {
      name: 'send_message',
      label: 'send_message',
      description: `Send a message to a teammate or 'team'. ${recipients}`,
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', minLength: 1, description: recipients },
          kind: { type: 'string', enum: ['question', 'help', 'handoff', 'chat'], description: 'Message kind.' },
          text: { type: 'string', minLength: 1, description: 'Message content.' },
        },
        required: ['to', 'kind', 'text'],
      },
      async execute(_id, args, signal) {
        if (typeof args?.to !== 'string' || typeof args?.text !== 'string') {
          throw new Error('to and text must be nonempty strings');
        }
        const to = args.to.trim();
        const text = args.text.trim();
        if (!to || !text) throw new Error('to and text must be nonempty strings');
        const kind = typeof args?.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'chat';
        const data = await officeRequest(
          messagesUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              author: request.agent_id,
              to,
              kind,
              text,
              task_id: request.task_id,
            }),
          },
          signal,
        );
        const parts = [`Sent ${kind} message to ${to}.`];
        if (data?.reply) parts.push(`Reply:\n${formatOfficeMessage(data.reply)}`);
        const unread = Array.isArray(data?.unread) ? data.unread : [];
        if (unread.length) parts.push(`Unread messages:\n${unread.map(formatOfficeMessage).join('\n')}`);
        return { content: [{ type: 'text', text: parts.join('\n\n') }], details: data };
      },
    },
    {
      name: 'read_messages',
      label: 'read_messages',
      description: 'Read unread messages addressed to you or the team.',
      parameters: { type: 'object', properties: {} },
      async execute(_id, _args, signal) {
        const data = await officeRequest(inboxUrl, { method: 'GET' }, signal);
        const messages = extractInboxMessages(data);
        const text = messages.length ? messages.map(formatOfficeMessage).join('\n') : 'No unread messages.';
        return { content: [{ type: 'text', text }], details: { count: messages.length, messages } };
      },
    },
  ];
}
