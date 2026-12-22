/**
 * config.next.js - the NEXT-BUILD test page's settings (published as next/config.js). Same fields as config.js:
 * The settings the phone page needs. None is a secret (all are visible to any browser anyway).
 *   apiUrl          the Apps Script API web app address (apps-script/Api.js), ends in /exec
 *   googleClientId  the OAuth client ID from Google Cloud; must match GOOGLE_CLIENT_ID in apps-script/Api.js
 *   storagePrefix   put in front of every name the page keeps on the phone. The live page and the next-build test
 *                   page (/next/) share one website address, so without it they would share sign-in and unsent saves.
 *                   Live: '' (empty). Next build: 'next-'.
 *   buildLabel      small label shown next to the page title; '' on live (no label). Next build: 'NEXT BUILD'.
 *   pageName        the browser tab / Home Screen name. Live: 'Expenses'. Next build: 'Expenses Next'.
 * The next-build test page uses config.next.js instead (copied as next/config.js when published).
 */
const CONFIG = {
  apiUrl: 'https://script.google.com/macros/s/AKfycbwiBjf9Uuz-CYxUc_1C2XFG52Sz3G-y6GLtNGuw49pY8e8tgp4n5holqwEAkezQ0KEJ/exec',
  googleClientId: '765897365302-r1us4neqjl102l3127jgtirltdbngm2r.apps.googleusercontent.com',
  storagePrefix: 'next-',
  buildLabel: 'NEXT BUILD',
  pageName: 'Expenses Next',
};
