import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execTool } from './lib/exec-tool.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'house-env-probe-'));
try {
  const execDir = join(scratch, 'tmp');
  const emptyGit = join(scratch, 'empty-git');
  await mkdir(execDir);
  await writeFile(emptyGit, '');
  const commandTool = execTool(process.cwd(), execDir, 5000, emptyGit, process.argv[2]);
  const command = [
    'for tool in sh git make gcc python python3 pip pip3 pytest node npm uv; do',
    '  location=$(command -v "$tool") && printf "tool %s %s\\n" "$tool" "$location"',
    'done',
    'for interpreter in python python3; do',
    '  if command -v "$interpreter" >/dev/null 2>&1; then',
    "    \"$interpreter\" -I -c 'import sys; print(\"version\", sys.argv[1], sys.version.split()[0])' \"$interpreter\"",
    "    \"$interpreter\" -c 'import importlib.util, sys; [print(\"module\", sys.argv[1], name) for name in (\"unittest\", \"pytest\", \"pip\") if importlib.util.find_spec(name)]' \"$interpreter\"",
    '  fi',
    'done',
  ].join('\n');
  const result = await commandTool.execute('probe', { command });
  if (result.details.exit_code !== 0) throw new Error(result.content[0].text);
  const capabilities = { tools: {}, versions: {}, modules: {} };
  for (const row of result.content[0].text.split('\n')) {
    const [kind, name, value] = row.split(' ', 3);
    if (kind === 'tool') capabilities.tools[name] = value;
    if (kind === 'version') capabilities.versions[name] = value;
    if (kind === 'module') (capabilities.modules[name] ??= []).push(value);
  }
  process.stdout.write(JSON.stringify(capabilities) + '\n');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
