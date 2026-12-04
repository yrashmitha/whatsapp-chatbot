import { useToast } from '../ui/Toast';

/**
 * Two things about an order the operator needs in a chat: did this customer come
 * from the website, and the link to send them to pay by card.
 *
 * "Web" means the Purchase goes to Meta as a website sale, so it is credited to
 * the website campaign (backend services/metaConversions.js). The pay link is
 * the bare /order/<id> page; it asks the CRM for the service and price itself.
 */
export default function OrderWebLinks({ order }) {
  const toast = useToast();
  if (!order?.from_web && !order?.pay_url) return null;
  return (
    <>
      {order.from_web && (
        <span className="text-xs px-1.5 py-0.5 rounded-md font-medium shrink-0"
              style={{ background: 'rgba(14,165,233,0.12)', color: '#0369a1' }}
              title={order.from_web === 'website'
                ? 'Ordered on the website. Its Purchase goes to Meta as a website sale.'
                : 'WhatsApp chat opened from the website (ref code). Its Purchase goes to Meta as a website sale.'}>
          Web
        </span>
      )}
      {order.pay_url && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            navigator.clipboard.writeText(order.pay_url).then(
              () => toast.success('Payment link copied'),
              () => toast.error('Copy failed. Long-press to copy the link'),
            );
          }}
          title={`Copy the card payment link to send the customer\n${order.pay_url}`}
          className="shrink-0 text-xs px-1.5 py-0.5 rounded border cursor-pointer bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100"
        >
          💳 Pay link
        </button>
      )}
    </>
  );
}
