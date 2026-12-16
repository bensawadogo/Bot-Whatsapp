/**
 * AfriBot — rendu PDF des reçus de paiement (fonctions pures, sans dépendance).
 *
 * Générateur PDF 1.4 minimal écrit à la main plutôt qu'une bibliothèque
 * (pdfkit…) : un reçu n'a besoin que de texte et de traits, et les clients
 * sont sur 2G/3G avec des téléphones d'entrée de gamme. Choix techniques :
 *  - polices STANDARD PDF (Courier, Courier-Bold, Helvetica-Bold) : aucune
 *    police embarquée, aucune image → quelques Ko seulement ;
 *  - Courier (chasse fixe) pour le corps : l'alignement à droite des montants
 *    est exact sans table de largeurs de glyphes ;
 *  - encodage WinAnsi (accents français : é, è, à, ç, —…) ; les caractères
 *    hors WinAnsi (emoji, alphabets non latins) sont retirés ou remplacés ;
 *  - fichier 100 % ASCII (octets non ASCII échappés en octal) : les offsets
 *    de la table xref se calculent sur la longueur de la chaîne ;
 *  - sortie déterministe (pas de date de création) : testable octet par octet.
 */

/** Ligne du reçu (prix unitaire figé au moment de la commande, FCFA). */
export interface ReceiptLine {
  name: string;
  quantity: number;
  unitPrice: number;
}

/** Données affichées sur le reçu (déjà résolues : noms produits, libellés). */
export interface ReceiptData {
  businessName: string;
  /** Référence courte de la commande (8 caractères, sans « # »). */
  orderRef: string;
  /** Instant du paiement, affiché dans le fuseau du commerçant. */
  paidAt: Date;
  /** Fuseau IANA du commerçant (ex : Africa/Ouagadougou). */
  timezone: string;
  lines: ReceiptLine[];
  /** Total encaissé (FCFA). */
  total: number;
  /** Libellé du moyen de paiement (ex : « Mobile Money — CinetPay »). */
  paymentMethod: string;
  transactionId: string;
  /** Formateur de montant (formatPrice : « 1 500 FCFA »). */
  formatAmount: (amount: number) => string;
}

// ---------------------------------------------------------------------------
// Mise en page (points PDF, A4 portrait)
// ---------------------------------------------------------------------------

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN_X = 50;
const TOP_Y = 790;
const BOTTOM_Y = 70;
/** Courier 10 pt : 6 pt par caractère → 80 colonnes = 480 pt. */
const COLUMNS = 80;
const BODY_SIZE = 10;
const LINE_HEIGHT = 14;
const LABEL_WIDTH = 14;
/** Longueur max du nom du commerce (Helvetica-Bold 16 pt, proportionnelle). */
const TITLE_MAX_CHARS = 45;

const FONT_BODY = 'F1'; // Courier
const FONT_BODY_BOLD = 'F2'; // Courier-Bold
const FONT_TITLE = 'F3'; // Helvetica-Bold

// ---------------------------------------------------------------------------
// Texte : normalisation WinAnsi + chaînes littérales PDF
// ---------------------------------------------------------------------------

/** Caractères WinAnsi hors Latin-1 (plage 0x80–0x9F) → octet. */
const WIN_ANSI_EXTRA: Readonly<Record<string, number>> = {
  '€': 0x80,
  '‚': 0x82,
  'ƒ': 0x83,
  '„': 0x84,
  '…': 0x85,
  '†': 0x86,
  '‡': 0x87,
  'ˆ': 0x88,
  '‰': 0x89,
  'Š': 0x8a,
  '‹': 0x8b,
  'Œ': 0x8c,
  'Ž': 0x8e,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
  '˜': 0x98,
  '™': 0x99,
  'š': 0x9a,
  '›': 0x9b,
  'œ': 0x9c,
  'ž': 0x9e,
  'Ÿ': 0x9f,
};

/** Octet WinAnsi d'un caractère, ou undefined s'il n'est pas encodable. */
function winAnsiByte(char: string): number | undefined {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0x20 && code <= 0x7e) return code;
  if (code >= 0xa0 && code <= 0xff) return code;
  return WIN_ANSI_EXTRA[char];
}

/** Emoji, pictogrammes, sélecteurs de variante : retirés sans remplacement. */
function isDroppable(code: number): boolean {
  return (
    code > 0xffff ||
    (code >= 0x2600 && code <= 0x27bf) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0x200d
  );
}

/**
 * Ramène un texte libre (saisi par le commerçant) à des caractères WinAnsi :
 * blancs/contrôles → espace, accents hors WinAnsi décomposés (ő → o),
 * emoji retirés, le reste → « ? ». Espaces multiples fusionnés.
 */
export function toWinAnsiText(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || code === 0x202f || code === 0x2007 || code === 0x2009) {
      out += ' ';
    } else if (winAnsiByte(char) !== undefined) {
      out += char;
    } else if (isDroppable(code)) {
      continue;
    } else {
      const base = char.normalize('NFD').replace(/[̀-ͯ]/g, '');
      out += base.length > 0 && [...base].every((c) => winAnsiByte(c) !== undefined) ? base : '?';
    }
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

/** Chaîne littérale PDF « (…) » 100 % ASCII (texte déjà normalisé WinAnsi). */
function pdfLiteral(text: string): string {
  let out = '(';
  for (const char of text) {
    const byte = winAnsiByte(char) ?? 0x3f; // « ? » (ne devrait pas arriver)
    if (char === '\\' || char === '(' || char === ')') out += `\\${char}`;
    else if (byte >= 0x20 && byte <= 0x7e) out += char;
    else out += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `${out})`;
}

/**
 * Chaîne de texte « hors contenu » (dictionnaire Info) : UTF-16BE en
 * hexadécimal avec BOM — les métadonnées n'utilisent pas WinAnsi.
 */
function pdfTextString(text: string): string {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

/** Tronque à `max` caractères (points de suspension WinAnsi « … »). */
function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** Découpe un texte en morceaux de `width` caractères (identifiants longs). */
function chunk(text: string, width: number): string[] {
  const chars = [...text];
  const parts: string[] = [];
  for (let i = 0; i < chars.length; i += width) parts.push(chars.slice(i, i + width).join(''));
  return parts.length > 0 ? parts : [''];
}

/** « gauche ……… droite » sur `COLUMNS` colonnes (gauche tronquée si besoin). */
function leftRight(left: string, right: string): string {
  const room = COLUMNS - [...right].length - 1;
  const l = truncate(left, Math.max(1, room));
  return `${l}${' '.repeat(Math.max(1, COLUMNS - [...l].length - [...right].length))}${right}`;
}

/** Date JJ/MM/AAAA HH:mm dans le fuseau donné (repli UTC si fuseau invalide). */
export function formatReceiptDate(date: Date, timezone: string): string {
  const format = (timeZone: string): string => {
    const parts = new Intl.DateTimeFormat('fr-FR', {
      timeZone,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')} (${timeZone})`;
  };
  try {
    return format(timezone);
  } catch {
    return format('UTC');
  }
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

/** Accumule les opérateurs de dessin page par page. */
class PageComposer {
  readonly pages: string[][] = [[]];
  private y = TOP_Y;

  constructor(private readonly continuationHeader: (composer: PageComposer) => void) {}

  private get ops(): string[] {
    return this.pages[this.pages.length - 1] as string[];
  }

  /** Nouvelle page si `height` ne tient plus au-dessus de la marge basse. */
  ensure(height: number): void {
    if (this.y - height >= BOTTOM_Y) return;
    this.pages.push([]);
    this.y = TOP_Y;
    this.continuationHeader(this);
  }

  text(content: string, font: string = FONT_BODY, size: number = BODY_SIZE, advance: number = LINE_HEIGHT): void {
    this.ensure(advance);
    this.ops.push(`BT /${font} ${size} Tf ${MARGIN_X} ${this.y} Td ${pdfLiteral(content)} Tj ET`);
    this.y -= advance;
  }

  rule(): void {
    this.ensure(LINE_HEIGHT);
    const lineY = this.y + 4;
    this.ops.push(`0.6 G 0.5 w ${MARGIN_X} ${lineY} m ${MARGIN_X + COLUMNS * 6} ${lineY} l S 0 G`);
    this.y -= LINE_HEIGHT / 2 + 2;
  }

  space(points: number): void {
    this.y -= points;
  }
}

/** Champ « Libellé    : valeur », valeur repliée sur plusieurs lignes si longue. */
function field(composer: PageComposer, label: string, value: string): void {
  const prefix = `${label.padEnd(LABEL_WIDTH)}: `;
  const parts = chunk(value, COLUMNS - prefix.length);
  parts.forEach((part, index) => {
    composer.text(`${index === 0 ? prefix : ' '.repeat(prefix.length)}${part}`);
  });
}

function tableHeader(composer: PageComposer): void {
  composer.rule();
  composer.text(leftRight('Article', 'Montant'), FONT_BODY_BOLD);
  composer.rule();
}

// ---------------------------------------------------------------------------
// Assemblage du fichier PDF
// ---------------------------------------------------------------------------

/** Sérialise objets + xref + trailer (tout est ASCII : offset = longueur). */
function serialize(pageContents: string[], title: string): Buffer {
  const fontObjects = ['Courier', 'Courier-Bold', 'Helvetica-Bold'].map(
    (base) => `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`,
  );
  // 1 Catalog, 2 Pages, 3-5 polices, 6 Info, puis (Page, Contenu) par page.
  const firstPageId = 7;
  const pageIds = pageContents.map((_, i) => firstPageId + i * 2);
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    ...fontObjects,
    `<< /Title ${pdfTextString(title)} /Producer (AfriBot) >>`,
  ];
  pageContents.forEach((content, i) => {
    const contentId = (pageIds[i] as number) + 1;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << /Font << /${FONT_BODY} 3 0 R /${FONT_BODY_BOLD} 4 0 R /${FONT_TITLE} 5 0 R >> >> ` +
        `/Contents ${contentId} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  if (!/^[\x20-\x7e\n]*$/.test(pdf)) {
    // Garde-fou : un octet non ASCII fausserait les offsets de la table xref.
    throw new Error('Reçu PDF : contenu non ASCII inattendu');
  }
  return Buffer.from(pdf, 'ascii');
}

/**
 * Génère le reçu PDF (A4, une ou plusieurs pages). Pur et déterministe :
 * mêmes données → mêmes octets.
 */
export function renderReceiptPdf(data: ReceiptData): Buffer {
  const ref = toWinAnsiText(data.orderRef);
  const composer = new PageComposer((c) => {
    c.text(`Reçu de paiement — Commande #${ref} (suite)`, FONT_BODY_BOLD);
    c.space(4);
    tableHeader(c);
  });

  composer.text(truncate(toWinAnsiText(data.businessName) || 'AfriBot', TITLE_MAX_CHARS), FONT_TITLE, 16, 24);
  composer.text('REÇU DE PAIEMENT', FONT_BODY_BOLD, 11, 22);
  field(composer, 'Commande', `#${ref}`);
  field(composer, 'Date', formatReceiptDate(data.paidAt, data.timezone));
  field(composer, 'Paiement', toWinAnsiText(data.paymentMethod));
  field(composer, 'Transaction', toWinAnsiText(data.transactionId));
  field(composer, 'Statut', 'PAYÉE');
  composer.space(6);

  tableHeader(composer);
  for (const line of data.lines) {
    const amount = data.formatAmount(line.quantity * line.unitPrice);
    const quantity = ` x ${line.quantity}`;
    // Seul le NOM est tronqué : la quantité et le montant restent toujours lisibles.
    const nameRoom = COLUMNS - [...amount].length - quantity.length - 1;
    const name = truncate(toWinAnsiText(line.name) || 'Article', Math.max(1, nameRoom));
    composer.text(leftRight(`${name}${quantity}`, amount));
  }
  composer.rule();
  composer.text(leftRight('TOTAL', data.formatAmount(data.total)), FONT_BODY_BOLD);
  composer.space(10);
  composer.text('Merci pour votre achat !');
  composer.text('Reçu généré automatiquement — conservez-le comme preuve de paiement.');

  const pages = composer.pages;
  const contents = pages.map((ops, i) =>
    pages.length > 1
      ? [...ops, `BT /${FONT_BODY} 8 Tf ${MARGIN_X} 40 Td ${pdfLiteral(`Page ${i + 1}/${pages.length}`)} Tj ET`].join('\n')
      : ops.join('\n'),
  );
  return serialize(contents, `Reçu — Commande #${ref}`);
}
