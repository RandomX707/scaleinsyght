import { STOP, words } from './catalog-selection.js';

/**
 * K26: when the planner has already declined a question (analytic_query_unsupported), name the question's words that
 * match nothing in the sources asked about, and the closest real tables. It only shapes the decline message: it never
 * decides whether a question is answered, refused or planned, and never reads the model's text. Computed on read from
 * the stored question and catalog; nothing is stored.
 */
export type DeclineSource = { name: string; type: string; assets: Array<{ qualified_name: string; columns: Array<{ name: string; label?: string | null }> }> };
export type DeclineFinding = { terms: string[]; sources: string[]; closest: string[] };

// Question, aggregation, comparison, time and join words: never named, whatever the catalog holds.
const ORDINARY = new Set(['as', 'at', 'be', 'than', 'then', 'into', 'out', 'up', 'down', 'about', 'over', 'under', 'between', 'within', 'after', 'before', 'during', 'since', 'until',
  'average', 'avg', 'mean', 'median', 'sum', 'min', 'max', 'minimum', 'maximum', 'amount', 'value', 'percent', 'percentage', 'rate', 'ratio', 'share', 'distinct', 'unique', 'separate', 'overall',
  'compare', 'comparison', 'difference', 'same', 'different', 'more', 'less', 'fewer', 'greater', 'smaller', 'larger', 'biggest', 'smallest', 'first', 'last', 'latest', 'earliest',
  'day', 'week', 'month', 'year', 'quarter', 'today', 'yesterday', 'time', 'date', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'join', 'link', 'match', 'matching', 'line', 'entry', 'entries', 'independently', 'separately', 'together', 'both', 'either', 'neither', 'other',
  'report', 'tell', 'find', 'get', 'return', 'include', 'including', 'exclude', 'excluding', 'without', 'not', 'no', 'yes', 'it', 'its', 'they', 'we', 'you', 'our', 'your', 'my',
  'can', 'could', 'would', 'should', 'will', 'please', 'there', 'here', 'also', 'just', 'still', 'ever', 'never', 'some', 'one', 'two', 'three', 'had', 'having', 'been',
  'data', 'dataset', 'system', 'connection', 'sheet', 'column', 'field', 'value', 'kind', 'type', 'group', 'grouped', 'breakdown', 'split', 'sorted']);
// Connector types and generic source words name a source, never a missing object: "PostgreSQL" in a question about a
// SQL Server selection names another connected source (4284, 1 Dec 2026).
const SOURCE_WORDS = new Set(['postgresql', 'postgres', 'sql', 'server', 'sqlserver', 'mssql', 'snowflake', 'excel', 'workbook', 'spreadsheet', 'dbt', 'tableau', 'power', 'bi', 'powerbi',
  'databricks', 'testbed', 'source', 'database', 'db', 'table', 'system', 'warehouse', 'connection', 'connector']);
const isOrdinary = (word: string) => SOURCE_WORDS.has(word) || STOP.has(word) || ORDINARY.has(word) || /^\d/.test(word) || word.length <= 2 || /(ed|ing)$/.test(word);

export function declineFinding(input: { question: string; sources: DeclineSource[]; vocabulary?: Record<string, string> }): DeclineFinding | null {
  const known = new Set<string>();
  for (const source of input.sources) {
    for (const word of words(`${source.name} ${source.type} ${source.type === 'sql_server' ? 'sql server' : ''} ${source.type === 'postgres' ? 'postgresql' : ''} ${source.type === 'excel' ? 'workbook' : ''}`)) known.add(word);
    for (const asset of source.assets) {
      for (const word of words(asset.qualified_name)) known.add(word);
      for (const column of asset.columns) for (const word of words(`${column.name} ${column.label ?? ''}`)) known.add(word);
    }
  }
  for (const [term, meaning] of Object.entries(input.vocabulary ?? {})) for (const word of words(`${term} ${meaning}`)) known.add(word);
  // Adjacent unmatched words form one phrase ("ambulance response"); words of one family are named once ("charges").
  const tokens = input.question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const phrases: string[][] = []; let current: string[] = [];
  for (const token of tokens) {
    const stem = words(token)[0] ?? token;
    if (!isOrdinary(token) && !isOrdinary(stem) && !known.has(stem)) current.push(token);
    else { if (current.length) phrases.push(current); current = []; }
  }
  if (current.length) phrases.push(current);
  const byStem = new Map<string, string>();
  for (const phrase of phrases) {
    const key = phrase.map((token) => words(token)[0] ?? token).join(' ');
    const shown = phrase.join(' ');
    if (!byStem.has(key) || shown.length > byStem.get(key)!.length) byStem.set(key, shown);
  }
  const terms = [...byStem.values()];
  if (!terms.length) return null;
  // Closest tables: the ones the question's other words point at (table name over column), ties by name.
  const asked = new Set(words(input.question).filter((word) => !isOrdinary(word)));
  const closest = input.sources.flatMap((source) => source.assets.map((asset) => {
    const bare = asset.qualified_name.slice(asset.qualified_name.lastIndexOf('.') + 1);
    const tableWords = new Set(words(bare)); const columnWords = new Set(asset.columns.flatMap((column) => words(`${column.name} ${column.label ?? ''}`)));
    let score = 0; for (const word of asked) score += tableWords.has(word) ? 3 : columnWords.has(word) ? 1 : 0;
    return { name: asset.qualified_name, score };
  })).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 3).map((item) => item.name);
  return { terms, sources: input.sources.map((source) => source.name), closest };
}

export function declineMessage(finding: DeclineFinding): string {
  const where = finding.sources.length > 1 ? `${finding.sources.slice(0, -1).join(', ')} or ${finding.sources.at(-1)}` : finding.sources[0] ?? 'the selected sources';
  const what = finding.terms.map((term) => `"${term}"`).join(finding.terms.length > 2 ? ', ' : ' or ');
  return `No table or column in ${where} matches ${what}.${finding.closest.length ? ` Closest tables: ${finding.closest.join(', ')}.` : ''}`;
}
