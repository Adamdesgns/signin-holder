// The only sites the holder knows. Adding one is a code change, reviewed, on purpose.
// fillOrigin is the ONE web address the Edge filler may put a password into.
// parents are the pages allowed to have that sign-in frame inside them.
// fillPath, when set, is the one page on that address the filler runs on (an address that also
// serves account settings and the like). accountLabel is what the phone calls the user name box.
// extension/sites.js carries the same list for the filler; a test keeps them equal.
export const SITES = {
  apple: {
    id: 'apple',
    name: 'Apple',
    accountLabel: 'Apple ID',
    shows: 'App Store Connect and developer.apple.com',
    fillOrigin: 'https://idmsa.apple.com',
    parents: ['https://appstoreconnect.apple.com', 'https://developer.apple.com'],
  },
  zoho: {
    id: 'zoho',
    name: 'Zoho',
    accountLabel: 'Email address',
    shows: 'Zoho Mail and other Zoho apps (US accounts, zoho.com)',
    fillOrigin: 'https://accounts.zoho.com',
    fillPath: '/signin',
    parents: [],
  },
};
export function getSite(id) {
  return Object.prototype.hasOwnProperty.call(SITES, id) ? SITES[id] : null;
}
