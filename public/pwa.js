(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/service-worker.js').then((reg) => {
        // Only try to subscribe on the logged-in app shell, not the login
        // screen — /api/push/subscribe requires a session anyway.
        if (!document.body.classList.contains('login-body')) {
          subscribeToPush(reg);
        }
      }).catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
    });
  }

  async function subscribeToPush(registration) {
    try {
      if (!('PushManager' in window)) return;

      if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return;
      }
      if (Notification.permission !== 'granted') return;

      const keyRes = await fetch('/api/push/vapid-public-key');
      if (!keyRes.ok) return; // not logged in yet, or not configured
      const { public_key } = await keyRes.json();
      if (!public_key) {
        // Server has no VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY set — push can't
        // work until those are added as env vars and the app is redeployed.
        // See README "Push notifications aren't working?" for the fix.
        console.warn('Push notifications disabled: VAPID keys are not configured on the server.');
        const warn = document.getElementById('pushConfigWarning');
        if (warn) warn.style.display = 'block';
        return;
      }

      let subscription = await registration.pushManager.getSubscription();

      // A push subscription is cryptographically bound to whichever VAPID
      // key was used when it was first created. If this browser already
      // subscribed once before (e.g. during earlier testing, or before the
      // VAPID env vars were finalized), reusing it here would silently keep
      // sending to a subscription the server can never successfully push
      // to again — permission stays "granted" so the user never sees any
      // error, it just quietly never arrives. Detect that mismatch and
      // resubscribe fresh instead of trusting an existing subscription.
      if (subscription) {
        const currentKey = urlBase64ToUint8Array(public_key);
        const boundKey = new Uint8Array(subscription.options.applicationServerKey || []);
        const matches = boundKey.length === currentKey.length &&
          boundKey.every((b, i) => b === currentKey[i]);
        if (!matches) {
          console.warn('Push subscription was bound to a different VAPID key — resubscribing.');
          await subscription.unsubscribe();
          subscription = null;
        }
      }

      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(public_key),
        });
      }

      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(subscription),
      });
      return { ok: true };
    } catch (err) {
      console.warn('Push subscription failed (non-fatal):', err);
      return { ok: false, error: err.message };
    }
  }

  // ===== Manual "force resubscribe" button =====
  // For fixing a stale subscription right now, on this device, without
  // waiting for the automatic mismatch-detection above to run on a future
  // page load. Unsubscribes unconditionally (unlike the automatic check,
  // which only unsubscribes on a detected key mismatch) so it also covers
  // cases like a subscription that silently failed to save server-side.
  window.addEventListener('load', () => {
    const btn = document.getElementById('resubscribeBtn');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const out = document.getElementById('resubscribeResult');
      if (out) out.textContent = 'Resubscribing…';
      try {
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        if (existing) await existing.unsubscribe();
        if (Notification.permission !== 'granted') {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') {
            if (out) out.textContent = '✗ Notification permission not granted';
            return;
          }
        }
        const keyRes = await fetch('/api/push/vapid-public-key');
        const { public_key } = await keyRes.json();
        if (!public_key) {
          if (out) out.textContent = '✗ Server has no VAPID keys configured';
          return;
        }
        const subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(public_key),
        });
        const saveRes = await fetch('/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subscription),
        });
        if (out) out.textContent = saveRes.ok
          ? '✓ Resubscribed on this device'
          : '✗ Server rejected the subscription';
      } catch (err) {
        if (out) out.textContent = '✗ ' + err.message;
      }
    });
  });

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  let deferredPrompt = null;
  const btn = document.getElementById('installAppBtn');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (btn) btn.hidden = false;
  });

  if (btn) {
    btn.addEventListener('click', async () => {
      if (!deferredPrompt) return;
      btn.hidden = true;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
    });
  }

  window.addEventListener('appinstalled', () => {
    if (btn) btn.hidden = true;
    deferredPrompt = null;
  });
})();