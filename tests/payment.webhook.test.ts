/**
 * Tests — validation zod des webhooks de paiement (payment.webhook.ts).
 * Le payload ne sert QU'À identifier la transaction : statut et montant sont
 * re-vérifiés auprès du fournisseur ailleurs (verifyPayment).
 */
import { parsePaymentWebhook } from '../src/modules/payments/payment.webhook';
import { PaymentProvider } from '../src/modules/payments/payment.types';

jest.mock('../src/config/env', () => ({
  config: { payment: { cinetpay: { siteId: 'site-1' } } },
}));

const PAWAPAY_UUID = '8a3f4b1e-2c7d-4e5a-9b6c-1d2e3f4a5b6c';

describe('parsePaymentWebhook', () => {
  it('reconnaît un webhook CinetPay (form-urlencoded cpm_*)', () => {
    expect(
      parsePaymentWebhook({ cpm_trans_id: 'tx-1', cpm_site_id: 'site-1', cpm_trans_status: 'ACCEPTED' }),
    ).toEqual({ provider: PaymentProvider.CINETPAY, transactionId: 'tx-1', reportedStatus: 'ACCEPTED' });
  });

  it('ignore une notification CinetPay destinée à un AUTRE site', () => {
    expect(parsePaymentWebhook({ cpm_trans_id: 'tx-1', cpm_site_id: 'autre-site' })).toBeNull();
  });

  it('reconnaît un callback PawaPay (depositId UUID)', () => {
    expect(parsePaymentWebhook({ depositId: PAWAPAY_UUID, status: 'COMPLETED' })).toEqual({
      provider: PaymentProvider.PAWAPAY,
      transactionId: PAWAPAY_UUID,
      reportedStatus: 'COMPLETED',
    });
  });

  it('refuse un depositId PawaPay qui n’est pas un UUID', () => {
    expect(parsePaymentWebhook({ depositId: 'not-a-uuid' })).toBeNull();
  });

  it('reconnaît un événement FedaPay (format event/data) et stringifie l’id numérique', () => {
    expect(
      parsePaymentWebhook({ event: 'transaction.approved', data: { id: 42, status: 'approved' } }),
    ).toEqual({ provider: PaymentProvider.FEDAPAY, transactionId: '42', reportedStatus: 'transaction.approved' });
  });

  it('reconnaît un événement FedaPay (format name/entity)', () => {
    expect(
      parsePaymentWebhook({ name: 'transaction.declined', entity: { id: 'abc', status: 'declined' } }),
    ).toMatchObject({ provider: PaymentProvider.FEDAPAY, transactionId: 'abc' });
  });

  it('refuse un événement FedaPay qui n’est pas transaction.*', () => {
    expect(parsePaymentWebhook({ event: 'customer.created', data: { id: 1 } })).toBeNull();
  });

  it.each([null, undefined, 'texte', 42, [], {}, { foo: 'bar' }])('refuse un payload inexploitable : %j', body => {
    expect(parsePaymentWebhook(body)).toBeNull();
  });

  it('refuse un identifiant de transaction démesuré (abus)', () => {
    expect(parsePaymentWebhook({ cpm_trans_id: 'x'.repeat(500) })).toBeNull();
  });
});
