// Retry only receipts delivered to this game account by its own payment dialog.
// Play's device-wide list does not identify the signed-in game account.
export function createPurchaseRecovery({ storage, post, onResult, onError, isCurrent }) {
  const memory = new Map();
  const inFlight = new Map();
  const prefix = 'hazira:play-receipt:';
  const forAccount = (id) => prefix + encodeURIComponent(id) + ':';
  const storeKey = (id, receipt) => forAccount(id) + encodeURIComponent(receipt.purchaseToken);

  function remember(id, receipt) {
    const key = storeKey(id, receipt);
    try {
      const saved = storage();
      if (saved) {
        saved.setItem(key, JSON.stringify(receipt));
        return;
      }
    } catch { /* retry in memory */ }
    memory.set(key, receipt);
  }

  function forget(key) {
    memory.delete(key);
    try { storage()?.removeItem(key); } catch { /* repeated verification is idempotent */ }
  }

  function receipts(id) {
    const head = forAccount(id);
    const entries = new Map();
    try {
      const saved = storage();
      for (let i = 0; i < (saved?.length || 0); i++) {
        const key = saved.key(i);
        if (!key?.startsWith(head)) continue;
        try {
          const receipt = JSON.parse(saved.getItem(key));
          if (typeof receipt?.productId === 'string' && typeof receipt?.purchaseToken === 'string') entries.set(key, receipt);
        } catch { /* ignore malformed local entries */ }
      }
    } catch { /* private browsing */ }
    for (const [key, receipt] of memory) if (key.startsWith(head)) entries.set(key, receipt);
    return entries.values();
  }

  function submit(context, receipt) {
    if (!isCurrent(context)) return Promise.resolve('retry');
    const key = storeKey(context.id, receipt);
    if (inFlight.has(key)) return inFlight.get(key);
    const request = Promise.resolve().then(async () => {
      if (!isCurrent(context)) return 'retry';
      let result;
      try { result = await post(context, receipt); } catch { return 'retry'; }
      const { ok, status, body } = result;
      if (!ok && isCurrent(context)) onError?.({ status, reason: body?.reason || '', error: body?.error || '' });
      if (!body || typeof body !== 'object') return 'retry';
      if (ok) {
        if (body.consumed === true) forget(key);
        if (isCurrent(context)) onResult(body);
        // Old servers may omit the status. Keep the receipt until confirmed.
        return body.consumed === true ? 'complete' : 'retry';
      }
      if (status === 409 || body.reason === 'canceled' || body.reason === 'invalid-token' || body.reason === 'already-consumed') {
        forget(key);
        return 'rejected';
      }
      return 'retry';
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  return {
    remember, submit,
    async retry(context) {
      // Serial requests avoid applying older balance snapshots out of order.
      for (const receipt of receipts(context.id)) await submit(context, receipt);
    },
    pending(id, productId) { return [...receipts(id)].some((p) => productId === undefined || p.productId === productId); },
  };
}
