/**
 * EXPLAIN QUERY PLAN + row counts до/після `migrate:indexes` на одному й тому самому bench-файлі (spec-05, §4).
 *
 * Працює з копією шаблону bench-БД: спочатку знімає план без індексів, потім застосовує index-міграцію
 * (`migrate(db, 'index')` + `ANALYZE`) і знімає план повторно. Результат — `reports/perf/explain.json|md`.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { isEntryPoint } from '../../src/db/cli-entry.js';
import { migrate } from '../../src/db/migrate.js';
import { BENCH_AGENT_IDS, pick } from './dataset.js';
import { readRowCounts, type RowCounts } from './db.js';
import {
  benchPaths,
  copyTemplateDatabase,
  ensureBenchDirectories,
  removeDatabaseFiles,
} from './paths.js';
import { ensureBenchTemplate } from './seed.js';

type PlanRow = {
  readonly id: number;
  readonly parent: number;
  readonly notused: number;
  readonly detail: string;
};
type ExplainedQuery = {
  readonly name: string;
  readonly sqlPreview: string;
  readonly plan: readonly string[];
};
type ExplainSnapshot = {
  readonly indexes: readonly string[];
  readonly rowCounts: RowCounts;
  readonly queries: readonly ExplainedQuery[];
};
type ExplainReport = {
  readonly generatedAt: string;
  readonly sqliteVersion: string;
  readonly benchDb: string;
  readonly appliedIndexMigrations: readonly string[];
  readonly before: ExplainSnapshot;
  readonly after: ExplainSnapshot;
};
type QuerySpec = {
  readonly name: string;
  readonly sql: string;
  readonly values: readonly (string | number | null)[];
  readonly preview: string;
};

/** Ті самі форми запитів, що в `src/modules/tickets/tickets.sqlite.repository.ts`. */
const TICKET_SELECT = `
  SELECT
    t.id, t.title, t.description, t.status, t.priority,
    t.reporter_id, t.assignee_id, t.created_at, t.updated_at,
    reporter.display_name AS reporter_display_name,
    assignee.display_name AS assignee_display_name
  FROM tickets t
  JOIN users reporter ON reporter.id = t.reporter_id
  LEFT JOIN users assignee ON assignee.id = t.assignee_id
`;

const COMMENT_SELECT = `
  SELECT c.id, c.ticket_id, c.author_id, c.body, c.created_at, u.display_name AS author_display_name
  FROM ticket_comments c
  JOIN users u ON u.id = c.author_id
`;

const buildListQuery = (where: string): string => `${TICKET_SELECT} ${where} ORDER BY t.id`.trim();

const buildCountCommentsQuery = (count: number): string =>
  `SELECT ticket_id, COUNT(*) AS total FROM ticket_comments WHERE ticket_id IN (${Array.from(
    { length: count },
    () => '?',
  ).join(', ')}) GROUP BY ticket_id`;

const buildQueries = (ticketIds: readonly number[]): readonly QuerySpec[] => [
  {
    name: 'listWithAuthors (no filter)',
    sql: buildListQuery(''),
    values: [],
    preview: 'SELECT … FROM tickets t JOIN users … ORDER BY t.id',
  },
  {
    name: 'listWithAuthors (status=new)',
    sql: buildListQuery('WHERE t.status = ?'),
    values: ['new'],
    preview: 'SELECT … FROM tickets t JOIN users … WHERE t.status = ? ORDER BY t.id',
  },
  {
    name: 'listWithAuthors (assigneeId=agent)',
    sql: buildListQuery('WHERE t.assignee_id = ?'),
    values: [pick(BENCH_AGENT_IDS, 0)],
    preview: 'SELECT … FROM tickets t JOIN users … WHERE t.assignee_id = ? ORDER BY t.id',
  },
  {
    name: 'findWithAuthors (by id)',
    sql: `${TICKET_SELECT} WHERE t.id = ?`,
    values: [1],
    preview: 'SELECT … FROM tickets t JOIN users … WHERE t.id = ?',
  },
  {
    name: 'countComments (all ticket ids)',
    sql: buildCountCommentsQuery(ticketIds.length),
    values: ticketIds,
    preview: `SELECT ticket_id, COUNT(*) … WHERE ticket_id IN (${ticketIds.length} × ?) GROUP BY ticket_id`,
  },
  {
    name: 'listComments (ticket 1)',
    sql: `${COMMENT_SELECT} WHERE c.ticket_id = ? ORDER BY c.id`,
    values: [1],
    preview: 'SELECT c.… FROM ticket_comments c JOIN users u … WHERE c.ticket_id = ? ORDER BY c.id',
  },
];

const readIndexes = (db: DatabaseSync): readonly string[] => {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all() as unknown as { name: string }[];
  return rows.map((row) => row.name);
};

const explainQuery = (db: DatabaseSync, query: QuerySpec): ExplainedQuery => {
  const rows = db
    .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .all(...[...query.values]) as unknown as PlanRow[];
  return { name: query.name, sqlPreview: query.preview, plan: rows.map((row) => row.detail) };
};

const takeSnapshot = (db: DatabaseSync, queries: readonly QuerySpec[]): ExplainSnapshot => ({
  indexes: readIndexes(db),
  rowCounts: readRowCounts(db),
  queries: queries.map((query) => explainQuery(db, query)),
});

export const runExplain = (): ExplainReport => {
  ensureBenchDirectories();
  ensureBenchTemplate();

  const workingDb = join(benchPaths.benchDir, 'bench-explain.db');
  copyTemplateDatabase(benchPaths.templateDb, workingDb);

  const db = new DatabaseSync(workingDb, { enableForeignKeyConstraints: true });
  try {
    const versionRow = db.prepare('SELECT sqlite_version() AS version').get() as unknown as
      { version?: string } | undefined;
    const ticketRows = db.prepare('SELECT id FROM tickets ORDER BY id').all() as unknown as {
      id: number;
    }[];
    const queries = buildQueries(ticketRows.map((row) => row.id));

    const before = takeSnapshot(db, queries);
    const appliedIndexMigrations = migrate(db, 'index');
    db.exec('ANALYZE');
    const after = takeSnapshot(db, queries);

    return {
      generatedAt: new Date().toISOString(),
      sqliteVersion: versionRow?.version ?? 'unknown',
      benchDb: workingDb,
      appliedIndexMigrations,
      before,
      after,
    };
  } finally {
    db.close();
    removeDatabaseFiles(workingDb);
  }
};

const renderPlan = (query: ExplainedQuery): string =>
  query.plan.length === 0
    ? '_(порожній план)_'
    : query.plan.map((detail) => `- ${detail}`).join('\n');

const renderSnapshotSection = (title: string, snapshot: ExplainSnapshot): string => {
  const indexes =
    snapshot.indexes.length === 0
      ? '_(немає)_'
      : snapshot.indexes.map((name) => `\`${name}\``).join(', ');

  return [
    `### ${title}`,
    '',
    `**Індекси:** ${indexes}`,
    '',
    '| Таблиця | Рядків |',
    '| --- | ---: |',
    ...Object.entries(snapshot.rowCounts).map(([table, count]) => `| \`${table}\` | ${count} |`),
    '',
    ...snapshot.queries.flatMap((query) => [
      `#### ${query.name}`,
      '',
      `\`${query.sqlPreview}\``,
      '',
      renderPlan(query),
      '',
    ]),
  ].join('\n');
};

export const renderExplainMarkdown = (report: ExplainReport): string =>
  [
    '# EXPLAIN QUERY PLAN: bench-БД до/після `migrate:indexes`',
    '',
    `- Згенеровано: ${report.generatedAt}`,
    `- SQLite: ${report.sqliteVersion}`,
    `- Файл: \`${report.benchDb}\` (копія шаблону, після прогону видаляється)`,
    `- Застосовані index-міграції: ${
      report.appliedIndexMigrations.length === 0
        ? '_(немає)_'
        : report.appliedIndexMigrations.map((version) => `\`${version}\``).join(', ')
    }`,
    '',
    renderSnapshotSection('До індексів (schema + дані)', report.before),
    renderSnapshotSection('Після `migrate:indexes` + `ANALYZE`', report.after),
    '> Порівняння планів: `SCAN` → `SEARCH … USING INDEX` там, де з\u2019явилися індекси; `USE TEMP B-TREE` для ORDER BY/GROUP BY — окрема ціль оптимізації.',
    '',
  ].join('\n');

const runCli = (): void => {
  const report = runExplain();
  writeFileSync(benchPaths.explainReportJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const markdown = renderExplainMarkdown(report);
  writeFileSync(benchPaths.explainReportMd, markdown, 'utf8');
  process.stdout.write(
    `${markdown}\nЗвіт: ${benchPaths.explainReportMd}\nJSON: ${benchPaths.explainReportJson}\n`,
  );
};

if (isEntryPoint(import.meta.url)) {
  runCli();
}
