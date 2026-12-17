// Something different each time a step or task is finished, so it stays worth reading.
// No streaks, no counts of what's left, nothing that can be "broken".

const STEP = [
  "Step done. Nice.",
  "That's one less thing.",
  "Done. On to the next small bit.",
  "Good, that moved it forward.",
  "Ticked off.",
  "Done. Keep the momentum or take a breath.",
  "That counts.",
  "Nice work on that one.",
];
const TASK = [
  "Done. That's off your plate.",
  "Finished. Well done.",
  "Done and dusted.",
  "That's handled.",
  "Finished. Take a moment if you like.",
  "Done. One less thing to carry.",
];

let last = -1;
function pick(list) {
  let i = Math.floor(Math.random() * list.length);
  if (i === last) i = (i + 1) % list.length;
  last = i;
  return list[i];
}

export const stepDone = () => pick(STEP);
export const taskDone = (title) => `${pick(TASK)} ${title ? `(${title})` : ""}`.trim();
