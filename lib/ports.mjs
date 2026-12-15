// Fixed numbers both sides agree on. The extension id comes from the public "key" in
// extension/manifest.json (its private half was thrown away: nobody signs anything with it,
// it only keeps the id the same wherever the folder is loaded from).
export const PORTS = { real: { local: 47431, phone: 47432 }, dev: { local: 47441, phone: 47442 } };
export const EXTENSION_ID = 'pnkejmgjnnamdpbedghojelopmebaieg';
export const EXTENSION_ORIGIN = 'chrome-extension://' + EXTENSION_ID;
