import type { FastifyReply } from "fastify";

const NEEDS_QUOTES = /[",\r\n]/;
/** A spreadsheet runs a cell that starts with one of these characters as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * Account labels and merchant names are typed by institutions, so a cell could carry a formula. Such text
 * is prefixed with an apostrophe; numbers, negative positions included, stay as they are.
 */
const neutralise = (text: string) => (FORMULA_START.exec(text) && !NUMBER.exec(text) ? `'${text}` : text);

/** The text of one cell. Report rows hold text, numbers and amounts; anything else is written as JSON. */
const cellText = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
};

const escape = (value: unknown) => {
  const text = neutralise(cellText(value));
  return NEEDS_QUOTES.exec(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Renders rows as RFC 4180 CSV with a header line. */
export function toCsv<T extends Record<string, unknown>>(rows: T[], columns: (keyof T & string)[]): string {
  const lines = [columns.join(","), ...rows.map((row) => columns.map((column) => escape(row[column])).join(","))];
  return `${lines.join("\r\n")}\r\n`;
}

/** Sends rows as a CSV download. */
export function sendCsv<T extends Record<string, unknown>>(
  reply: FastifyReply,
  fileName: string,
  rows: T[],
  columns: (keyof T & string)[],
): FastifyReply {
  return reply
    .header("content-type", "text/csv; charset=utf-8")
    .header("content-disposition", `attachment; filename="${fileName}"`)
    .send(toCsv(rows, columns));
}
