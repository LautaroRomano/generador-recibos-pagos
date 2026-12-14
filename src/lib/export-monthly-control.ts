import type { Borders, Border, Cell, Fill, Font, Workbook, Worksheet } from "exceljs";
import type { Client, Payment } from "@/types";

/**
 * Control mensual de pagos ("Control Auditoría Interna - Revisión de cuentas"),
 * con el mismo formato que la planilla CONTROL AUDITORIA Int.Gral 2026.xlsx:
 * socios agrupados por lote y, por cada concepto, Recibo Nº / Pago fecha / Monto.
 * Se agrega: último pago registrado y estado del mes, más una hoja con los que
 * no pagaron y una de resumen.
 */

export const MONTH_NAMES = [
  "ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO",
  "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE",
];

// Columnas de la planilla en el orden de la plantilla, con el concepto del sistema que les corresponde.
const CONCEPT_GROUPS = [
  { header: "CUOTA  MANTENIMIENTO PREDIO", conceptType: "Mantenimiento" },
  { header: "CUOTA  SOCIOS", conceptType: "Sociedad" },
  { header: "CUOTA  AYUDA ORDINARIA", conceptType: "Otros" },
  { header: "CUOTA  AYUDA EXTRAORDINARIA", conceptType: "Expensa extraordinaria" },
] as const;

const STATUS_PAID = "PAGÓ";
const STATUS_PAID_BY_LOTE = "PAGÓ (LOTE)";
const STATUS_UNPAID = "NO PAGÓ";

const MONEY_FORMAT = '"$" #,##0.00';
const DATE_FORMAT = "dd/mm/yy";

// --- estilos (tomados de la plantilla) -------------------------------------

const GOLD = "FFBF9000"; // acento 4 de Office oscurecido 25%, como el título de la plantilla
const GRAY_TEXT = "FF808080";
const LIGHT_GRAY = "FFBFBFBF";

const solid = (argb: string): Fill => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
const FILL_TITLE = solid(GOLD);
const FILL_HEADER = solid("FFFFF2CC");
const FILL_PAID = solid("FFE2EFDA");
const FILL_PAID_LOTE = solid("FFFFF2CC");
const FILL_UNPAID = solid("FFF8CBAD");

const MEDIUM: Partial<Border> = { style: "medium" };
const THIN: Partial<Border> = { style: "thin" };
const DOTTED: Partial<Border> = { style: "dotted" };
const DOTTED_GRAY: Partial<Border> = { style: "dotted", color: { argb: LIGHT_GRAY } };

const font = (f: Partial<Font> = {}): Partial<Font> => ({ name: "Calibri", size: 11, ...f });
const CENTER = { horizontal: "center", vertical: "middle" } as const;

function style(c: Cell, opts: { font?: Partial<Font>; fill?: Fill; border?: Partial<Borders>; center?: boolean; numFmt?: string }) {
  if (opts.font) c.font = opts.font;
  if (opts.fill) c.fill = opts.fill;
  if (opts.border) c.border = opts.border;
  if (opts.center) c.alignment = CENTER;
  if (opts.numFmt) c.numFmt = opts.numFmt;
}

function boxRange(ws: Worksheet, r1: number, c1: number, r2: number, c2: number, b: Partial<Border> = MEDIUM) {
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = ws.getCell(r, c);
      cell.border = {
        ...cell.border,
        ...(r === r1 ? { top: b } : {}),
        ...(r === r2 ? { bottom: b } : {}),
        ...(c === c1 ? { left: b } : {}),
        ...(c === c2 ? { right: b } : {}),
      };
    }
  }
}

// --- helpers ---------------------------------------------------------------

// Las fechas se guardan como medianoche UTC del día elegido: se usa la parte YYYY-MM-DD
// para no correr el día por zona horaria.
function dayKey(iso: string): string {
  return iso.slice(0, 10);
}

function toDate(iso: string): Date {
  const [y, m, d] = dayKey(iso).split("-").map(Number);
  return new Date(y, m - 1, d);
}

// Número de serie de Excel para la fecha (evita corrimientos por zona horaria).
function excelSerial(d: Date): number {
  return (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

function isInMonth(iso: string, year: number, month: number): boolean {
  return dayKey(iso).slice(0, 7) === `${year}-${String(month + 1).padStart(2, "0")}`;
}

function formatReceiptNumber(n: number): string {
  return `0001-${String(n).padStart(6, "0")}`;
}

function loteNumber(lote?: string): number | null {
  const match = lote?.match(/\d+/);
  return match ? Number(match[0]) : null;
}

function loteKey(lote?: string): string {
  const n = loteNumber(lote);
  if (n !== null) return `#${n}`;
  return lote?.trim().toUpperCase() || "";
}

function loteLabel(lote?: string): string {
  const n = loteNumber(lote);
  return n !== null ? `LOTE ${n}` : lote?.trim().toUpperCase() || "";
}

function paymentTotal(p: Payment): number {
  return p.concepts.reduce((s, c) => s + c.amount, 0);
}

function spaced(s: string): string {
  return s.split("").join(" ");
}

interface ConceptCell {
  receipt: string;
  date: Date | null;
  amount: number | null;
}

interface ClientRow {
  client: Client;
  loteKey: string;
  concepts: ConceptCell[];
  paidThisMonth: boolean;
  status: string;
  lastPayment: Payment | null;
}

// --- cálculo ---------------------------------------------------------------

function buildRows(clients: Client[], payments: Payment[], year: number, month: number): ClientRow[] {
  const endOfMonthKey = `${year}-${String(month + 1).padStart(2, "0")}-31`;

  const byClient = new Map<string, Payment[]>();
  for (const p of payments) {
    const list = byClient.get(p.clientId) ?? [];
    list.push(p);
    byClient.set(p.clientId, list);
  }

  const sortedClients = [...clients].sort((a, b) => {
    const la = loteNumber(a.lote);
    const lb = loteNumber(b.lote);
    if (la !== null && lb !== null && la !== lb) return la - lb;
    if (la === null && lb !== null) return 1;
    if (la !== null && lb === null) return -1;
    const ka = loteKey(a.lote);
    const kb = loteKey(b.lote);
    if (ka !== kb) return ka.localeCompare(kb);
    return a.fullName.localeCompare(b.fullName);
  });

  const rows: ClientRow[] = sortedClients.map((client) => {
    const own = byClient.get(client.id) ?? [];
    const monthPayments = own
      .filter((p) => isInMonth(p.date, year, month))
      .sort((a, b) => dayKey(a.date).localeCompare(dayKey(b.date)));

    const concepts: ConceptCell[] = CONCEPT_GROUPS.map(({ conceptType }) => {
      const matching = monthPayments.filter((p) => p.concepts.some((c) => c.conceptType === conceptType));
      if (matching.length === 0) return { receipt: "", date: null, amount: null };
      const amount = matching.reduce(
        (s, p) => s + p.concepts.filter((c) => c.conceptType === conceptType).reduce((a, c) => a + c.amount, 0),
        0
      );
      return {
        receipt: matching.map((p) => formatReceiptNumber(p.number)).join(" / "),
        date: toDate(matching[matching.length - 1].date),
        amount,
      };
    });

    const lastPayment =
      own
        .filter((p) => dayKey(p.date) <= endOfMonthKey)
        .sort((a, b) => dayKey(b.date).localeCompare(dayKey(a.date)))[0] ?? null;

    const paidThisMonth = monthPayments.length > 0;
    return {
      client,
      loteKey: loteKey(client.lote),
      concepts,
      paidThisMonth,
      status: paidThisMonth ? STATUS_PAID : STATUS_UNPAID,
      lastPayment,
    };
  });

  // Como en la planilla: el mantenimiento se paga por lote. Si un integrante del lote lo pagó,
  // los demás muestran el mismo recibo y fecha (sin monto) y figuran como pagado por el lote.
  const MANT = 0;
  const lotes = new Map<string, ClientRow[]>();
  for (const r of rows) {
    if (!r.loteKey) continue;
    const list = lotes.get(r.loteKey) ?? [];
    list.push(r);
    lotes.set(r.loteKey, list);
  }
  for (const members of lotes.values()) {
    const payer = members.find((m) => m.concepts[MANT].amount !== null);
    if (!payer) continue;
    for (const m of members) {
      if (m === payer || m.concepts[MANT].amount !== null) continue;
      m.concepts[MANT] = { receipt: payer.concepts[MANT].receipt, date: payer.concepts[MANT].date, amount: null };
      if (!m.paidThisMonth) m.status = STATUS_PAID_BY_LOTE;
    }
  }

  return rows;
}

// --- hojas -----------------------------------------------------------------

// Columnas (1-based, como exceljs): A margen | B lote corto | C LOTE n | D nombre | E nº |
// F-Q 4 conceptos x (recibo, fecha, monto) | R-S último pago | T estado | U total general
const COL_LOTE_SHORT = 2;
const COL_LOTE = 3;
const COL_NAME = 4;
const COL_NUM = 5;
const FIRST_CONCEPT_COL = 6;
const COL_LAST_DATE = FIRST_CONCEPT_COL + CONCEPT_GROUPS.length * 3;
const COL_LAST_RECEIPT = COL_LAST_DATE + 1;
const COL_STATUS = COL_LAST_RECEIPT + 1;
const COL_TOTAL = COL_STATUS + 1;

function buildControlSheet(wb: Workbook, rows: ClientRow[], monthName: string, year: number) {
  const ws = wb.addWorksheet(monthName, {
    views: [{ state: "frozen", ySplit: 6, xSplit: COL_NUM, showGridLines: false }],
    pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  ws.columns = [
    { width: 1.2 },
    { width: 6 },
    { width: 8 },
    { width: 30 },
    { width: 4.5 },
    ...CONCEPT_GROUPS.flatMap(() => [{ width: 12.5 }, { width: 11 }, { width: 13.5 }]),
    { width: 11 },
    { width: 12.5 },
    { width: 14 },
    { width: 16 },
  ];

  // Título
  ws.getRow(1).height = 8.25;
  ws.getRow(2).height = 23.25;
  ws.getRow(3).height = 6.75;
  ws.mergeCells(2, COL_LOTE_SHORT, 2, COL_TOTAL);
  const title = ws.getCell(2, COL_LOTE_SHORT);
  title.value = `C O N T R O L      A U D I T O R I A      I N T E R N A       -       R E V I S I O N    D E    C U E N T A S      M E S     ${spaced(monthName)}     ${spaced(String(year))}`;
  style(title, { font: font({ bold: true, size: 12 }), fill: FILL_TITLE, center: true });
  boxRange(ws, 2, COL_LOTE_SHORT, 2, COL_TOTAL);

  // Encabezados (filas 4-6)
  const headerFont = font({ bold: true, size: 10 });
  const header = (r1: number, c1: number, r2: number, c2: number, text: string) => {
    if (r1 !== r2 || c1 !== c2) ws.mergeCells(r1, c1, r2, c2);
    const c = ws.getCell(r1, c1);
    c.value = text;
    style(c, { font: headerFont, fill: FILL_HEADER, center: true });
    c.alignment = { ...CENTER, wrapText: true };
    boxRange(ws, r1, c1, r2, c2);
  };
  ws.getRow(4).height = 16.5;
  ws.getRow(5).height = 15;
  ws.getRow(6).height = 15;

  header(4, COL_LOTE_SHORT, 6, COL_NUM, "LISTADO DE SOCIOS GENERAL");
  header(4, FIRST_CONCEPT_COL, 4, COL_LAST_DATE - 1, `MES   ${monthName}   ${year}`);
  CONCEPT_GROUPS.forEach((g, i) => {
    const c = FIRST_CONCEPT_COL + i * 3;
    header(5, c, 5, c + 2, g.header);
    ["RECIBO Nº", "PAGO FECHA", "MONTO"].forEach((label, k) => {
      const cell = ws.getCell(6, c + k);
      cell.value = label;
      style(cell, {
        font: headerFont,
        fill: FILL_HEADER,
        center: true,
        border: { top: MEDIUM, bottom: MEDIUM, left: k === 0 ? MEDIUM : DOTTED, right: k === 2 ? MEDIUM : DOTTED },
      });
    });
  });
  header(4, COL_LAST_DATE, 5, COL_LAST_RECEIPT, "ÚLTIMO PAGO REGISTRADO");
  [["FECHA", COL_LAST_DATE], ["RECIBO Nº", COL_LAST_RECEIPT]].forEach(([label, c]) => {
    const cell = ws.getCell(6, c as number);
    cell.value = label as string;
    style(cell, {
      font: headerFont,
      fill: FILL_HEADER,
      center: true,
      border: { top: MEDIUM, bottom: MEDIUM, left: c === COL_LAST_DATE ? MEDIUM : DOTTED, right: c === COL_LAST_DATE ? DOTTED : MEDIUM },
    });
  });
  header(4, COL_STATUS, 6, COL_STATUS, "ESTADO DEL MES");

  // Socios
  const FIRST_DATA_ROW = 7;
  let r = FIRST_DATA_ROW;
  let prevLote: string | null = null;
  rows.forEach((row, i) => {
    const n = loteNumber(row.client.lote);
    const firstOfLote = row.loteKey !== prevLote || !row.loteKey;
    prevLote = row.loteKey;
    const top = firstOfLote ? MEDIUM : DOTTED;
    ws.getRow(r).height = 13;

    const bShort = ws.getCell(r, COL_LOTE_SHORT);
    if (firstOfLote && row.loteKey) bShort.value = n !== null ? `L${n}` : row.client.lote?.toUpperCase();
    style(bShort, {
      font: font({ size: 12 }),
      center: true,
      border: { left: MEDIUM, right: THIN, top: firstOfLote ? MEDIUM : undefined },
    });

    const lote = ws.getCell(r, COL_LOTE);
    lote.value = loteLabel(row.client.lote);
    style(lote, { font: font({ size: 8, color: { argb: GRAY_TEXT } }), center: true, border: { left: THIN, right: THIN, top, bottom: DOTTED_GRAY } });

    const name = ws.getCell(r, COL_NAME);
    name.value = row.client.fullName.toUpperCase();
    style(name, { font: font({ size: 10, bold: firstOfLote }), border: { left: THIN, right: THIN, top, bottom: DOTTED_GRAY } });

    const num = ws.getCell(r, COL_NUM);
    num.value = i + 1;
    style(num, { font: font({ size: 8, color: { argb: GRAY_TEXT } }), center: true, border: { left: THIN, right: MEDIUM, top, bottom: DOTTED_GRAY } });

    row.concepts.forEach((cc, j) => {
      const c = FIRST_CONCEPT_COL + j * 3;
      const values: [string | number | null, string | undefined][] = [
        [cc.receipt || null, undefined],
        [cc.date ? excelSerial(cc.date) : null, DATE_FORMAT],
        [cc.amount, MONEY_FORMAT],
      ];
      values.forEach(([v, fmt], k) => {
        const cell = ws.getCell(r, c + k);
        cell.value = v;
        style(cell, {
          font: font(),
          numFmt: fmt,
          border: { top, bottom: DOTTED, left: k === 0 ? MEDIUM : DOTTED, right: k === 2 ? MEDIUM : DOTTED },
        });
        if (k === 1) cell.alignment = { horizontal: "center" };
      });
    });

    const lastDate = ws.getCell(r, COL_LAST_DATE);
    lastDate.value = row.lastPayment ? excelSerial(toDate(row.lastPayment.date)) : "SIN PAGOS";
    style(lastDate, { font: font({ color: row.lastPayment ? undefined : { argb: "FFC00000" } }), numFmt: DATE_FORMAT, border: { top, bottom: DOTTED, left: MEDIUM, right: DOTTED } });
    lastDate.alignment = { horizontal: "center" };

    const lastReceipt = ws.getCell(r, COL_LAST_RECEIPT);
    lastReceipt.value = row.lastPayment ? formatReceiptNumber(row.lastPayment.number) : null;
    style(lastReceipt, { font: font(), border: { top, bottom: DOTTED, left: DOTTED, right: MEDIUM } });

    const status = ws.getCell(r, COL_STATUS);
    status.value = row.status;
    style(status, {
      font: font({ bold: true, size: 10, color: { argb: row.status === STATUS_UNPAID ? "FFC00000" : "FF375623" } }),
      fill: row.status === STATUS_PAID ? FILL_PAID : row.status === STATUS_PAID_BY_LOTE ? FILL_PAID_LOTE : FILL_UNPAID,
      center: true,
      border: { top, bottom: DOTTED, left: MEDIUM, right: MEDIUM },
    });
    r++;
  });
  const lastDataRow = r - 1;
  if (rows.length) boxRange(ws, FIRST_DATA_ROW, COL_LOTE_SHORT, lastDataRow, COL_STATUS);

  // Totales (como la fila de totales de la plantilla)
  const totalRow = r;
  ws.getRow(totalRow).height = 18;
  const totalLabel = ws.getCell(totalRow, COL_NAME);
  totalLabel.value = "TOTALES";
  style(totalLabel, { font: font({ bold: true }), center: true });

  const totalRefs: string[] = [];
  CONCEPT_GROUPS.forEach((_, j) => {
    const c = FIRST_CONCEPT_COL + j * 3 + 2;
    const col = ws.getColumn(c).letter;
    const result = rows.reduce((s, row) => s + (row.concepts[j].amount ?? 0), 0);
    const cell = ws.getCell(totalRow, c);
    cell.value = rows.length ? { formula: `SUM(${col}${FIRST_DATA_ROW}:${col}${lastDataRow})`, result } : result;
    style(cell, { font: font({ bold: true }), numFmt: MONEY_FORMAT, center: true, border: { top: MEDIUM, bottom: MEDIUM, left: MEDIUM, right: MEDIUM } });
    totalRefs.push(`${col}${totalRow}`);
  });

  const grandLabel = ws.getCell(totalRow, COL_STATUS);
  grandLabel.value = "TOTAL GENERAL";
  style(grandLabel, { font: font({ bold: true, size: 10 }), center: true });
  const grand = ws.getCell(totalRow, COL_TOTAL);
  grand.value = {
    formula: `SUM(${totalRefs.join(",")})`,
    result: rows.reduce((s, row) => s + row.concepts.reduce((a, cc) => a + (cc.amount ?? 0), 0), 0),
  };
  style(grand, { font: font({ bold: true }), fill: FILL_TITLE, numFmt: MONEY_FORMAT, center: true, border: { top: MEDIUM, bottom: MEDIUM, left: MEDIUM, right: MEDIUM } });

  // Firmas
  const sigDots = totalRow + 3;
  const sigRow = sigDots + 1;
  ws.getRow(sigDots).height = 33;
  const signatures: [number, number, string][] = [
    [COL_NAME, COL_NAME, "FIRMA   PRESIDENTE"],
    [FIRST_CONCEPT_COL, FIRST_CONCEPT_COL + 2, "FIRMA  TESORERO"],
    [FIRST_CONCEPT_COL + 4, FIRST_CONCEPT_COL + 6, "FIRMA SECRETARIA"],
    [FIRST_CONCEPT_COL + 8, FIRST_CONCEPT_COL + 10, "FIRMA REVISOR DE CUENTAS"],
  ];
  for (const [c1, c2, label] of signatures) {
    if (c1 !== c2) {
      ws.mergeCells(sigDots, c1, sigDots, c2);
      ws.mergeCells(sigRow, c1, sigRow, c2);
    }
    const dots = ws.getCell(sigDots, c1);
    dots.value = "…............................................";
    dots.alignment = { horizontal: "center", vertical: "bottom" };
    const sig = ws.getCell(sigRow, c1);
    sig.value = label;
    sig.alignment = { horizontal: "center" };
  }

  ws.pageSetup.printArea = `A1:${ws.getColumn(COL_TOTAL).letter}${sigRow}`;
}

function sheetHeader(ws: Worksheet, text: string, lastCol: number) {
  ws.getRow(1).height = 23;
  ws.mergeCells(1, 1, 1, lastCol);
  const c = ws.getCell(1, 1);
  c.value = text;
  style(c, { font: font({ bold: true, size: 12 }), fill: FILL_TITLE, center: true });
  boxRange(ws, 1, 1, 1, lastCol);
}

function tableHeader(ws: Worksheet, rowNum: number, labels: string[]) {
  labels.forEach((label, i) => {
    const c = ws.getCell(rowNum, i + 1);
    c.value = label;
    style(c, { font: font({ bold: true, size: 10 }), fill: FILL_HEADER, center: true, border: { top: MEDIUM, bottom: MEDIUM, left: THIN, right: THIN } });
    c.alignment = { ...CENTER, wrapText: true };
  });
  ws.getRow(rowNum).height = 28;
}

function buildPendingSheet(wb: Workbook, rows: ClientRow[], year: number, month: number) {
  const ws = wb.addWorksheet("NO PAGARON", { views: [{ state: "frozen", ySplit: 3, showGridLines: false }] });
  const today = new Date();
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === month;
  const reference = isCurrentMonth ? new Date(today.getFullYear(), today.getMonth(), today.getDate()) : new Date(year, month + 1, 0);

  const labels = ["LOTE", "SOCIO", "TELÉFONO", "EMAIL", "ÚLTIMO PAGO", "RECIBO Nº", "CONCEPTOS ÚLTIMO PAGO", "MONTO ÚLTIMO PAGO", "DÍAS SIN PAGAR"];
  ws.columns = [10, 32, 16, 28, 13, 13, 30, 18, 12].map((width) => ({ width }));
  sheetHeader(ws, `SOCIOS QUE NO PAGARON EN ${MONTH_NAMES[month]} ${year}`, labels.length);
  tableHeader(ws, 3, labels);

  const pending = rows.filter((r) => r.status === STATUS_UNPAID);
  pending.forEach((row, i) => {
    const lp = row.lastPayment;
    const lastDate = lp ? toDate(lp.date) : null;
    const values: (string | number | null)[] = [
      loteLabel(row.client.lote) || null,
      row.client.fullName.toUpperCase(),
      row.client.phone || null,
      row.client.email || null,
      lastDate ? excelSerial(lastDate) : "SIN PAGOS",
      lp ? formatReceiptNumber(lp.number) : null,
      lp ? Array.from(new Set(lp.concepts.map((c) => c.conceptType))).join(", ") : null,
      lp ? paymentTotal(lp) : null,
      lastDate ? Math.round((reference.getTime() - lastDate.getTime()) / 86_400_000) : null,
    ];
    const r = 4 + i;
    values.forEach((v, k) => {
      const cell = ws.getCell(r, k + 1);
      cell.value = v;
      style(cell, { font: font({ size: 10, color: k === 4 && !lastDate ? { argb: "FFC00000" } : undefined }), border: { bottom: DOTTED_GRAY, left: THIN, right: THIN } });
      if (k === 4) cell.numFmt = DATE_FORMAT;
      if (k === 7) cell.numFmt = MONEY_FORMAT;
      if (k === 0 || k === 4 || k === 5 || k === 8) cell.alignment = { horizontal: "center" };
    });
  });
  if (pending.length) boxRange(ws, 4, 1, 3 + pending.length, labels.length);

  const totalCell = ws.getCell(5 + pending.length, 1);
  totalCell.value = `Total socios sin pagar: ${pending.length}`;
  totalCell.font = font({ bold: true });
}

function buildSummarySheet(wb: Workbook, rows: ClientRow[], monthName: string, year: number) {
  const ws = wb.addWorksheet("RESUMEN", { views: [{ showGridLines: false }] });
  ws.columns = [{ width: 32 }, { width: 18 }, { width: 10 }];

  const paid = rows.filter((r) => r.status === STATUS_PAID).length;
  const paidByLote = rows.filter((r) => r.status === STATUS_PAID_BY_LOTE).length;
  const unpaid = rows.filter((r) => r.status === STATUS_UNPAID).length;
  const total = rows.length;
  const pct = (n: number) => (total ? n / total : 0);

  sheetHeader(ws, `RESUMEN ${monthName} ${year}`, 3);

  tableHeader(ws, 3, ["ESTADO", "SOCIOS", "%"]);
  const statusRows: [string, number, Fill][] = [
    ["Pagaron", paid, FILL_PAID],
    ["Cubiertos por pago del lote", paidByLote, FILL_PAID_LOTE],
    ["No pagaron", unpaid, FILL_UNPAID],
  ];
  statusRows.forEach(([label, n, fill], i) => {
    const r = ws.getRow(4 + i);
    r.values = [label, n, pct(n)];
    r.getCell(1).fill = fill;
    r.getCell(3).numFmt = "0.0%";
    r.getCell(2).alignment = { horizontal: "center" };
  });
  const totalStatus = ws.getRow(7);
  totalStatus.values = ["Total socios", total, total ? 1 : 0];
  totalStatus.font = font({ bold: true });
  totalStatus.getCell(3).numFmt = "0.0%";
  totalStatus.getCell(2).alignment = { horizontal: "center" };
  boxRange(ws, 4, 1, 7, 3);

  tableHeader(ws, 9, ["CONCEPTO", "RECAUDADO"]);
  CONCEPT_GROUPS.forEach((g, j) => {
    const r = ws.getRow(10 + j);
    r.values = [g.header.replace(/\s+/g, " "), rows.reduce((s, row) => s + (row.concepts[j].amount ?? 0), 0)];
    r.getCell(2).numFmt = MONEY_FORMAT;
  });
  const grandRow = ws.getRow(10 + CONCEPT_GROUPS.length);
  grandRow.values = ["TOTAL GENERAL", rows.reduce((s, r) => s + r.concepts.reduce((a, c) => a + (c.amount ?? 0), 0), 0)];
  grandRow.font = font({ bold: true });
  grandRow.getCell(2).numFmt = MONEY_FORMAT;
  grandRow.getCell(2).fill = FILL_TITLE;
  boxRange(ws, 10, 1, 10 + CONCEPT_GROUPS.length, 2);
}

// --- API pública -----------------------------------------------------------

/** Arma el libro de control mensual. month: 0-11 */
export async function buildMonthlyControlWorkbook(
  clients: Client[],
  payments: Payment[],
  year: number,
  month: number
): Promise<Workbook> {
  const ExcelJS = (await import("exceljs")).default;
  const monthName = MONTH_NAMES[month];
  const rows = buildRows(clients, payments, year, month);

  const wb = new ExcelJS.Workbook();
  wb.creator = "Generador de recibos";
  wb.created = new Date();
  buildControlSheet(wb, rows, monthName, year);
  buildPendingSheet(wb, rows, year, month);
  buildSummarySheet(wb, rows, monthName, year);
  return wb;
}

/** Genera y descarga el Excel de control mensual en el navegador. month: 0-11 */
export async function exportMonthlyControlToExcel(clients: Client[], payments: Payment[], year: number, month: number) {
  const wb = await buildMonthlyControlWorkbook(clients, payments, year, month);
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `CONTROL AUDITORIA ${MONTH_NAMES[month]} ${year}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
