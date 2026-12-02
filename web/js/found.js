const pathParts = window.location.pathname.split('/').filter(Boolean);
const finderCode = pathParts[pathParts.length - 1] || '';
let attachedCoords = null;

const el = (id) => document.getElementById(id);

function showError(msg) {
  const box = el('finderErrorBox');
  box.textContent = msg;
  box.classList.remove('hidden');
}

async function loadFinderCard() {
  try {
    const res = await fetch(`/api/finder/${encodeURIComponent(finderCode)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Invalid or expired recovery card.');
    }
    el('finderLoadingCard').classList.add('hidden');
    el('finderCard').classList.remove('hidden');
    el('finderDeviceLabel').textContent = `${data.deviceLabel} (${data.platform})`;
    el('finderOwnerNote').textContent = data.ownerReturnNote;
  } catch (err) {
    el('finderLoadingCard').textContent = err.message;
  }
}

el('attachGpsBtn').addEventListener('click', () => {
  if (!('geolocation' in navigator)) {
    el('finderGpsStatus').textContent = 'Browser geolocation unavailable';
    return;
  }
  el('finderGpsStatus').textContent = 'Acquiring pickup GPS pin...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      attachedCoords = {
        lat: Number(pos.coords.latitude.toFixed(6)),
        lng: Number(pos.coords.longitude.toFixed(6))
      };
      el('finderGpsStatus').textContent = `Pin attached: ${attachedCoords.lat}, ${attachedCoords.lng}`;
    },
    (geoErr) => {
      el('finderGpsStatus').textContent = `Could not get GPS (${geoErr.message})`;
    },
    { enableHighAccuracy: true, timeout: 10_000 }
  );
});

el('finderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('finderErrorBox').classList.add('hidden');
  el('finderSuccessBox').classList.add('hidden');
  el('submitFinderBtn').disabled = true;

  try {
    const res = await fetch(`/api/finder/${encodeURIComponent(finderCode)}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        finderNote: el('finderNoteInput').value,
        contactHint: el('finderContactInput').value,
        lat: attachedCoords?.lat ?? null,
        lng: attachedCoords?.lng ?? null
      })
    });
    const receipt = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(receipt.error || `Failed (${res.status})`);
    }
    el('finderSuccessBox').textContent = `Sent safely to the owner of ${receipt.deviceLabel} (Report ID: ${receipt.reportId}). Thank you!`;
    el('finderSuccessBox').classList.remove('hidden');
    el('finderForm').reset();
    attachedCoords = null;
    el('finderGpsStatus').textContent = 'No GPS attached';
  } catch (err) {
    showError(err.message);
  } finally {
    el('submitFinderBtn').disabled = false;
  }
});

loadFinderCard();
