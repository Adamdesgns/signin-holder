// The only sites the holder knows. Adding one is a code change, reviewed, on purpose.
// fillOrigin is the ONE web address the Edge filler may put a password into.
// parents are the pages allowed to have that sign-in frame inside them.
// extension/sites.js carries the same list for the filler; a test keeps them equal.
export const SITES = {
  apple: {
    id: 'apple',
    name: 'Apple',
    shows: 'App Store Connect and developer.apple.com',
    fillOrigin: 'https://idmsa.apple.com',
    parents: ['https://appstoreconnect.apple.com', 'https://developer.apple.com'],
  },
};
export function getSite(id) {
  return Object.prototype.hasOwnProperty.call(SITES, id) ? SITES[id] : null;
}
