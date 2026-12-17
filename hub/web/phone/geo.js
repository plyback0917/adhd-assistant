// Location only while the app is open (iOS doesn't let web apps track in the background).
// Arriving and leaving places in the background comes from the Shortcuts automations.

export function currentPosition({ timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Location isn't available here."));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }),
      (err) => reject(new Error(err.code === 1 ? "Location is off for this app. Allow it in Settings > Privacy > Location." : "Couldn't get a location fix.")),
      { enableHighAccuracy: true, timeout, maximumAge: 60_000 },
    );
  });
}

const LAST_KEY = "geo.lastSentAt";

/** Sends one fix when the app is opened, at most every 10 minutes, if he turned location on. */
export async function sendFixIfDue(outbox, { minMinutes = 10 } = {}) {
  if (localStorage.getItem("geo.enabled") !== "1") return;
  const last = Number(localStorage.getItem(LAST_KEY) || 0);
  if (Date.now() - last < minMinutes * 60_000) return;
  try {
    const fix = await currentPosition();
    localStorage.setItem(LAST_KEY, String(Date.now()));
    await outbox.add("POST", "/location", { device: "iphone", ...fix, at: new Date().toISOString() });
  } catch {
    /* no fix this time */
  }
}
