/**
 * Tests — validation zod de RECEIPT_PDF_ENABLED (src/config/env.ts).
 * Chaque cas recharge env.ts dans un registre de modules isolé.
 */
function loadReceiptsConfig(value: string | undefined): { pdfEnabled: boolean } {
  const previous = process.env.RECEIPT_PDF_ENABLED;
  if (value === undefined) delete process.env.RECEIPT_PDF_ENABLED;
  else process.env.RECEIPT_PDF_ENABLED = value;
  try {
    let receipts: { pdfEnabled: boolean } | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      receipts = (require('../src/config/env') as typeof import('../src/config/env')).config.receipts;
    });
    return receipts as { pdfEnabled: boolean };
  } finally {
    if (previous === undefined) delete process.env.RECEIPT_PDF_ENABLED;
    else process.env.RECEIPT_PDF_ENABLED = previous;
  }
}

describe('RECEIPT_PDF_ENABLED', () => {
  it.each([undefined, ''])('absente ou vide (%p) → activé par défaut', (value) => {
    expect(loadReceiptsConfig(value).pdfEnabled).toBe(true);
  });

  it.each([
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['false', false],
    [' False ', false],
    ['0', false],
  ])('%p → %p', (value, expected) => {
    expect(loadReceiptsConfig(value).pdfEnabled).toBe(expected);
  });

  it('valeur invalide → arrêt au démarrage (fail-fast) avec message explicite', () => {
    expect(() => loadReceiptsConfig('peut-etre')).toThrow('RECEIPT_PDF_ENABLED');
  });
});
