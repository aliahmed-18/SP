// npm run doctor — checks the local setup and says exactly what to fix (database login problems especially).
// Read-only: it changes nothing. Works on Windows, macOS and Linux.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const isWin = process.platform === 'win32';
let problems = 0;
const ok = (m) => console.log(`  ✓ ${m}`);
const note = (m) => console.log(`  · ${m}`);
const bad = (m, ...fix) => {
  problems++;
  console.log(`  ✗ ${m}`);
  for (const f of fix) console.log(`      ${f}`);
};
const mask = (url) => url.replace(/\/\/([^:/@]+):([^@]*)@/, '//$1:***@');
const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: root, encoding: 'utf8', timeout: 60_000, shell: false, ...opts });

console.log('\nGetit doctor — checking your setup\n');

// 1. Node.js
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj > 22 || (maj === 22 && min >= 12)) ok(`Node.js ${process.versions.node}`);
else
  bad(
    `Node.js ${process.versions.node} is too old`,
    'Install Node.js 22 LTS from nodejs.org, then open a new terminal.',
  );

// 2. .env file
const envPath = path.join(root, '.env');
if (!existsSync(envPath)) {
  const lookalikes = readdirSync(root).filter((f) => /^\.?env/i.test(f) && f !== '.env.example');
  if (lookalikes.length)
    bad(
      `No .env file, but found: ${lookalikes.join(', ')} (Notepad often adds ".txt")`,
      isWin ? `Rename it: ren "${lookalikes[0]}" .env` : `Rename it: mv "${lookalikes[0]}" .env`,
    );
  else bad('No .env file', isWin ? 'Create it: copy .env.example .env' : 'Create it: cp .env.example .env');
  finish();
}
const file = {};
for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m) file[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
}
ok(`.env found (${envPath})`);

// 3. Variables set on the computer itself win over .env — a common hidden cause.
for (const key of ['DATABASE_URL', 'TEST_DATABASE_URL', 'DB_PORT']) {
  const sys = process.env[key];
  if (sys !== undefined && sys !== file[key])
    bad(
      `${key} is set on this computer (${mask(sys)}) and overrides .env (${mask(file[key] ?? 'not set')})`,
      isWin
        ? `Remove it (PowerShell): [Environment]::SetEnvironmentVariable('${key}', $null, 'User')`
        : `Remove it from your shell profile (~/.zshrc, ~/.bashrc) or run: unset ${key}`,
      isWin
        ? `If it is still there, also as admin: [Environment]::SetEnvironmentVariable('${key}', $null, 'Machine')`
        : '',
      'Then close this terminal, open a new one and run npm run doctor again.',
    );
}
const dbUrlText = process.env.DATABASE_URL ?? file.DATABASE_URL;
if (!dbUrlText) {
  bad('DATABASE_URL is missing in .env', 'Copy the DATABASE_URL lines from .env.example into .env.');
  finish();
}
let dbUrl;
try {
  dbUrl = new URL(dbUrlText);
} catch {
  bad(`DATABASE_URL is not a valid address: ${mask(dbUrlText)}`, 'Copy it again from .env.example.');
  finish();
}
const host = dbUrl.hostname;
const port = Number(dbUrl.port || 5432);
const isLocal = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
ok(`DATABASE_URL → ${mask(dbUrlText)}`);
if (
  isLocal &&
  (decodeURIComponent(dbUrl.username) !== 'getit' || decodeURIComponent(dbUrl.password) !== 'getit')
)
  note(
    'The user/password in DATABASE_URL differ from docker-compose.yml (getit / getit) — fine only if you changed both.',
  );
const dbPort = Number(process.env.DB_PORT ?? file.DB_PORT ?? 5432);
if (isLocal && dbPort !== port)
  bad(
    `DATABASE_URL uses port ${port}, but DB_PORT (the Docker database's port) is ${dbPort}`,
    `Make them the same in .env (DB_PORT=${port}, or ${dbPort} in both URLs), then: docker compose up -d`,
  );

// 4. Docker database
let docker = { state: 'unknown', port: null };
if (isLocal) {
  const ps = run('docker', ['compose', 'ps', '--all', '--format', 'json']);
  if (ps.error?.code === 'ENOENT') {
    bad(
      'Docker is not installed (or not on PATH)',
      'Install Docker Desktop, open it, then: docker compose up -d',
    );
    docker.state = 'none';
  } else if (ps.status !== 0) {
    bad(
      'Docker Desktop is not running',
      'Open Docker Desktop, wait for "Engine running", then: docker compose up -d',
    );
    docker.state = 'none';
  } else {
    const text = ps.stdout.trim();
    let rows;
    try {
      rows = text.startsWith('[')
        ? JSON.parse(text)
        : text
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l));
    } catch {
      rows = [];
    }
    const db = rows.find((r) => r.Service === 'db');
    if (!db) {
      bad('The project database container does not exist yet', 'Create and start it: docker compose up -d');
      docker.state = 'none';
    } else {
      docker.state = db.State;
      docker.port = (db.Publishers ?? []).find((p) => p.TargetPort === 5432)?.PublishedPort ?? null;
      if (db.State !== 'running')
        bad(
          `The project database container is "${db.State}", not running`,
          'Start it: docker compose up -d   (if it fails with "port is already allocated", see the port check below)',
        );
      else ok(`Docker database running${db.Health ? ` (${db.Health})` : ''} on port ${docker.port}`);
      if (db.State === 'running' && docker.port && docker.port !== port)
        bad(
          `Docker publishes the database on port ${docker.port}, but DATABASE_URL uses ${port}`,
          `Set DB_PORT=${port} in .env and run: docker compose up -d`,
        );
    }
  }
}

// 5. Who else listens on the port? (another PostgreSQL installed on the computer is the usual culprit)
function listeners(p) {
  const names = new Set();
  if (isWin) {
    const ns = run('netstat', ['-ano', '-p', 'tcp']);
    const pids = new Set();
    for (const l of (ns.stdout ?? '').split(/\r?\n/)) {
      const c = l.trim().split(/\s+/);
      if (c.length >= 5 && c[3] === 'LISTENING' && c[1].endsWith(`:${p}`)) pids.add(c[4]);
    }
    const ns6 = run('netstat', ['-ano', '-p', 'tcpv6']);
    for (const l of (ns6.stdout ?? '').split(/\r?\n/)) {
      const c = l.trim().split(/\s+/);
      if (c.length >= 5 && c[3] === 'LISTENING' && c[1].endsWith(`:${p}`)) pids.add(c[4]);
    }
    for (const pid of pids) {
      const t = run('tasklist', ['/FO', 'CSV', '/NH', '/FI', `PID eq ${pid}`]);
      const name = /^"([^"]+)"/.exec((t.stdout ?? '').trim())?.[1];
      if (name) names.add(name.toLowerCase());
    }
  } else {
    const ls = run('lsof', ['-nP', `-iTCP:${p}`, '-sTCP:LISTEN']);
    for (const l of (ls.stdout ?? '').split(/\r?\n/).slice(1))
      if (l.trim()) names.add(l.split(/\s+/)[0].toLowerCase());
  }
  return [...names];
}
const answers = await new Promise((resolve) => {
  const s = net.connect({ host: host.replace(/^\[|\]$/g, ''), port, timeout: 3000 });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('timeout', () => (s.destroy(), resolve(false)));
  s.once('error', () => resolve(false));
});
let otherPostgres = false;
if (isLocal) {
  const names = listeners(port);
  otherPostgres = names.some((n) => /^postgres/.test(n));
  if (names.length) note(`Listening on port ${port}: ${names.join(', ')}`);
  if (otherPostgres)
    bad(
      `A PostgreSQL installed on this computer (not Docker) uses port ${port} — the app logs in there and fails`,
      'Fix (no admin needed): in .env set',
      `    DB_PORT=5433`,
      `    DATABASE_URL=postgresql://getit:getit@localhost:5433/getit`,
      `    TEST_DATABASE_URL=postgresql://getit:getit@localhost:5433/getit_test`,
      'then: docker compose down   and   docker compose up -d   and run npm run doctor again.',
      isWin ? `Or stop it (PowerShell as admin): Get-Service *postgres* | Stop-Service` : '',
    );
  else if (answers && docker.state !== 'running')
    bad(
      `Something answers on port ${port}, but it is not the project's Docker database`,
      'Use another port: DB_PORT=5433 in .env and 5433 in both URLs, then docker compose up -d.',
    );
}
if (!answers) bad(`Nothing answers on ${host}:${port}`, 'Start the database: docker compose up -d');

// 6. Log in to the database exactly like npm run db:migrate does
if (answers) {
  const st = run(
    process.execPath,
    [path.join(root, 'server', 'scripts', 'prisma.mjs'), 'migrate', 'status'],
    {
      cwd: path.join(root, 'server'),
      env: { ...process.env, DATABASE_URL: dbUrlText },
    },
  );
  const out = `${st.stdout ?? ''}\n${st.stderr ?? ''}`;
  if (/P1000|Authentication failed/i.test(out)) {
    if (!otherPostgres)
      bad(
        'Login refused (P1000): the database was created earlier with another password',
        'Recreate the Docker database (deletes only the local data): docker compose down -v   then   docker compose up -d',
        'Then: npm run db:migrate   and   npm run db:seed',
      );
  } else if (/P1001|Can't reach/i.test(out))
    bad('The database does not answer (P1001)', 'docker compose up -d');
  else if (/P1003|does not exist/i.test(out))
    bad(
      'The "getit" database does not exist on that server',
      'docker compose down -v   then   docker compose up -d',
    );
  else if (/not yet been applied|Following migration/i.test(out))
    bad('Logged in, but the tables are missing or old', 'Run: npm run db:migrate   then   npm run db:seed');
  else if (/up to date/i.test(out)) ok('Logged in to the database; tables are up to date');
  else note(`Prisma said: ${out.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
}

finish();

function finish() {
  console.log(
    problems
      ? `\n${problems} problem(s) found. Fix them from the top, then run npm run doctor again.\n`
      : '\nAll good. Start the app: npm run dev\n',
  );
  process.exit(problems ? 1 : 0);
}
