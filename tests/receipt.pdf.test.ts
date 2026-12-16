/**
 * Tests — rendu PDF des reçus (receipt.pdf.ts) : générateur pur, sans
 * dépendance. Vérifie la structure PDF (en-tête, xref), le contenu (référence,
 * total, statut), le poids (clients 2G/3G) et la normalisation du texte.
 */
import { formatReceiptDate, renderReceiptPdf, toWinAnsiText, type ReceiptData } from '../src/modules/payments/receipt.pdf';
import { formatPrice } from '../src/shared/format';

/** Cible produit : un reçu doit rester léger pour les réseaux 2G/3G. */
const MAX_RECEIPT_BYTES = 50 * 1024;

function makeData(overrides: Partial<ReceiptData> = {}): ReceiptData {
  return {
    businessName: 'Boutique Wendé',
    orderRef: '0123abcd',
    paidAt: new Date('2026-12-15T14:32:00Z'),
    timezone: 'Africa/Ouagadougou',
    lines: [
      { name: 'Riz parfumé 5 kg', quantity: 2, unitPrice: 4500 },
      { name: 'Huile 1 L', quantity: 1, unitPrice: 1500 },
    ],
    total: 10500,
    paymentMethod: 'Mobile Money — CinetPay',
    transactionId: 'tx-cp-0123abcd-42',
    formatAmount: formatPrice,
    ...overrides,
  };
}

/** Texte « latin1 » du PDF (le fichier est 100 % ASCII, accents en octal). */
const asText = (pdf: Buffer): string => pdf.toString('latin1');

describe('renderReceiptPdf', () => {
  it('produit un PDF valide : en-tête %PDF-1.4, fin %%EOF, polices standard uniquement', () => {
    const pdf = asText(renderReceiptPdf(makeData()));
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('/BaseFont /Courier ');
    expect(pdf).toContain('/Encoding /WinAnsiEncoding');
    // Aucune police embarquée ni image : poids minimal.
    expect(pdf).not.toMatch(/FontFile|\/Subtype \/Image/);
  });

  it('contient la référence commande, chaque ligne, le total, le statut et la transaction', () => {
    const pdf = asText(renderReceiptPdf(makeData()));
    expect(pdf).toContain('#0123abcd');
    expect(pdf).toContain('Riz parfum\\351 5 kg x 2');
    expect(pdf).toContain('9 000 FCFA');
    expect(pdf).toContain('Huile 1 L x 1');
    expect(pdf).toContain('TOTAL');
    expect(pdf).toContain('10 500 FCFA');
    expect(pdf).toContain('PAY\\311E');
    expect(pdf).toContain('tx-cp-0123abcd-42');
    expect(pdf).toContain('Mobile Money \\227 CinetPay');
    expect(pdf).toContain('15/12/2026 14:32 \\(Africa/Ouagadougou\\)');
  });

  it('reste sous 50 Ko : quelques Ko pour un panier courant, < 50 Ko même avec 200 lignes', () => {
    const small = renderReceiptPdf(makeData());
    expect(small.length).toBeLessThan(5 * 1024);

    const lines = Array.from({ length: 200 }, (_, i) => ({ name: `Produit ${i + 1}`, quantity: 1, unitPrice: 500 }));
    const big = renderReceiptPdf(makeData({ lines, total: 100_000 }));
    expect(big.length).toBeLessThan(MAX_RECEIPT_BYTES);
  });

  it('pagine un long panier (pages numérotées, en-tête de suite) sans perdre de ligne', () => {
    const lines = Array.from({ length: 120 }, (_, i) => ({ name: `Produit ${i + 1}`, quantity: 1, unitPrice: 500 }));
    const pdf = asText(renderReceiptPdf(makeData({ lines, total: 60_000 })));
    const pageCount = Number(/\/Count (\d+)/.exec(pdf)?.[1]);
    expect(pageCount).toBeGreaterThan(1);
    expect(pdf).toContain(`(Page ${pageCount}/${pageCount})`);
    expect(pdf).toContain('Commande #0123abcd \\(suite\\)');
    for (let i = 1; i <= 120; i++) expect(pdf).toContain(`(Produit ${i} x 1 `);
  });

  it('table xref cohérente : chaque offset pointe sur « N 0 obj »', () => {
    const pdf = asText(renderReceiptPdf(makeData()));
    const startxref = Number(/startxref\n(\d+)\n/.exec(pdf)?.[1]);
    expect(pdf.slice(startxref, startxref + 4)).toBe('xref');
    const entries = [...pdf.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries.length).toBeGreaterThan(5);
    entries.forEach((offset, index) => {
      expect(pdf.slice(offset).startsWith(`${index + 1} 0 obj\n`)).toBe(true);
    });
  });

  it('déterministe : mêmes données → mêmes octets', () => {
    expect(renderReceiptPdf(makeData()).equals(renderReceiptPdf(makeData()))).toBe(true);
  });

  it('échappe les parenthèses et antislashs des noms saisis (pas de PDF cassé)', () => {
    const pdf = asText(renderReceiptPdf(makeData({ lines: [{ name: 'Sac (grand) \\ 50kg', quantity: 1, unitPrice: 100 }] })));
    expect(pdf).toContain('Sac \\(grand\\) \\\\ 50kg x 1');
  });

  it('tronque un nom trop long mais garde toujours la quantité et le montant', () => {
    const pdf = asText(
      renderReceiptPdf(makeData({ lines: [{ name: 'Très long nom '.repeat(10), quantity: 3, unitPrice: 1000 }] })),
    );
    expect(pdf).toMatch(/\\205 x 3 +3 000 FCFA\)/);
  });

  it('nom de commerce vide → repli « AfriBot »', () => {
    expect(asText(renderReceiptPdf(makeData({ businessName: '  ' })))).toContain('(AfriBot)');
  });
});

describe('toWinAnsiText', () => {
  it('conserve les accents français et les signes WinAnsi', () => {
    expect(toWinAnsiText('Crème brûlée — 1 500 €')).toBe('Crème brûlée — 1 500 €');
  });

  it('retire les emoji, décompose les accents hors WinAnsi, remplace le reste par « ? »', () => {
    expect(toWinAnsiText('🛒 Riz  🍚 5kg')).toBe('Riz 5kg');
    expect(toWinAnsiText('Ŋgɔ Őrs')).toBe('?g? Ors');
  });

  it('remplace retours à la ligne et espaces fines par des espaces simples', () => {
    expect(toWinAnsiText('Ligne 1\nLigne\u202f2\t')).toBe('Ligne 1 Ligne 2');
  });
});

describe('formatReceiptDate', () => {
  it('affiche la date dans le fuseau du commerçant', () => {
    expect(formatReceiptDate(new Date('2026-12-15T23:30:00Z'), 'Africa/Nairobi')).toBe(
      '16/12/2026 02:30 (Africa/Nairobi)',
    );
  });

  it('fuseau invalide → repli UTC (ne lève jamais)', () => {
    expect(formatReceiptDate(new Date('2026-12-15T14:32:00Z'), 'Pas/UnFuseau')).toBe('15/12/2026 14:32 (UTC)');
  });
});
