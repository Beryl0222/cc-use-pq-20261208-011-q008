const NEEDS_QUOTES = /[",\r\n]/;

export function formatRecord(fields: readonly string[]): string {
  return fields
    .map(field => NEEDS_QUOTES.test(field) ? `"${field.replaceAll('"', '""')}"` : field)
    .join(",") + "\r\n";
}
