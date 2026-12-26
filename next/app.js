/**
 * app.js - what the phone page does (web/ folder, hosted on GitHub Pages). Plain JavaScript, no libraries.
 *
 * Talks to the Apps Script API (apps-script/Api.js) at CONFIG.apiUrl (config.js) with fetch().
 * Sign-in: "Sign in with Google" -> the Google token is checked by the API once -> the API gives back its own
 * session token, kept on this phone (localStorage) for 30 days, sent with every request.
 *
 * Opening the page with ?say=dinner%2045 fills in and checks that sentence straight away
 * (used by the iPhone Shortcut "Log expense": Siri listens, then opens this page).
 *
 * The page keeps a list of cards, NEWEST FIRST (owner, 21-Dec-2026). Each card is:
 *   { key, expense, status, editing, summary, savedId, number, of, saveError, sentAt, took, timings }
 *     expense  - the expense from the server (amount, currency, category, date, ...)
 *     status   - 'open' | 'busy' (amount/date being recalculated) | 'sending' (being saved: shown as "Done",
 *                the server is still finishing - Step 8.5) | 'saved' (the server answered: really saved)
 *     auto, autoTried - saved automatically (no Confirm - owner 21-Dec-2026) / an automatic save was tried
 *     touched  - changed by hand (category tapped, amount/date changed): never saved or replaced automatically
 *     saveError - why the last save failed (shown in red; the card is open again to retry)
 *     took, timings - seconds from Confirm to "saved", and the server's step times (for testing - owner)
 *     editing  - null | 'amount' | 'date'  (which small editor is open)
 *     number, of - "Expense 2 of 3" within one sentence
 * Every change calls draw(), which redraws the progress bar and all cards from this list.
 * Saved entries are changed on the 📋 Entries tab itself, under the entry (owner, 22-Dec-2026, pilot fix 1).
 */

// ---------------------------------------------------------------------------
// Page state
// ---------------------------------------------------------------------------
const state = {
  reader: null,        // Step 8.5: the sentence reader running on the phone (null = ask the server instead)
  readerData: null,    // its data from the start-up: keywords, categoryNames, currencyHistory, version
  rates: {},           // exchange rates to SGD already fetched this session: { USD: 1.35 }
  categories: [],      // [{ name, label }] from the server
  firstDateInput: '',  // limits for the date picker (the budget year)
  lastDateInput: '',
  cards: [],
  nextKey: 1,
  earlyCheck: null,    // Step 8.6: a Siri sentence read before start-up finished { sentence, keys, summary }
};

const $ = function (id) { return document.getElementById(id); };

// ---------------------------------------------------------------------------
// Start-up: signed in already (session on this phone)? Then start; otherwise show "Sign in with Google".
// ---------------------------------------------------------------------------
// Every name kept on the phone starts with CONFIG.storagePrefix ('' on live, 'next-' on the next-build test page),
// so the two pages never share sign-in, kept data or unsent saves (they share one website address).
const STORAGE_PREFIX = CONFIG.storagePrefix || '';
const SESSION_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerSession';
// Actions that only READ or work something out (nothing is saved), so they can safely be sent again
// when the connection drops - e.g. right after Siri hands over to Safari. Saves are never re-sent
// automatically, so an expense can never be logged twice.
const SAFE_TO_RETRY = ['getStartupData', 'previewForPage', 'updateCardForPage', 'listEntriesForDay',
  'getPhoneReader', 'rateForPage', 'suggestCategoryForPage',
  'getSettings', 'listEntriesForCleanup', 'getHistoryTotals', 'getHistoryItems', 'getHistoryMonthItems'];
const RETRY_WAIT_SECONDS = [1, 3]; // wait 1 s, then 3 s, before giving up
// A request with no answer by then counts as failed. Changes get longer: undoing many entries at once takes time.
const READ_TIMEOUT_SECONDS = 30;
const SAVE_TIMEOUT_SECONDS = 120;
// Actions that change something: sent with keepalive so they finish even if the app is closed straight away.
const SAVING_ACTIONS = ['saveFromPage', 'saveManyFromPage', 'saveEditFromPage', 'removeEntry', 'undoEntriesForCleanup',
  'changeDefaultCurrency', 'deleteCurrencyChange', 'syncHandEditsNow', 'signOut'];
const sentenceFromLink = new URLSearchParams(window.location.search).get('say') || '';
// ?say=… (Siri) so a reload does not log it twice; ?fresh=… (left by the automatic update below) just to tidy up.
if (window.location.search) history.replaceState(null, '', window.location.pathname);

// The version of this page, from the ?v=… tag index.html loaded app.js with (used by the automatic update check).
const PAGE_VERSION = (function () {
  const script = document.currentScript;
  const found = script && script.src ? script.src.match(/[?&]v=([^&]+)/) : null;
  return found ? decodeURIComponent(found[1]) : '';
})();

// (The buttons are wired up and the page started at the END of this file - see startPage.)

/** Loads the categories etc. and shows the app. */
function startApp() {
  $('starting').classList.add('hidden');
  $('signInScreen').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('who').textContent = readSession().userName;
  // Show what Siri heard straight away, so it is never lost even if the server is slow to answer.
  if (sentenceFromLink) $('sentence').value = sentenceFromLink;
  // Step 8.6: a Siri sentence becomes a card AT ONCE from the phone's kept reader + keywords, without waiting
  // for the server's start-up answer (which takes a few seconds: it also checks for hand edits).
  const readAtOnce = sentenceFromLink ? checkSiriSentenceAtOnce(sentenceFromLink) : false;
  showBanner('Loading…', '');
  callServer('getStartupData', [], function (data) {
    state.categories = data.categories;
    state.firstDateInput = data.firstDateInput;
    state.lastDateInput = data.lastDateInput;
    state.readerData = data.reader;
    keepReaderData(data.reader);
    keepCategories(data);
    // From the phone's own copy when it is current; once ready, the Siri card is re-read with the fresh keywords.
    loadPhoneReader(refreshEarlyCards);
    $('check').disabled = false;
    if (readAtOnce) draw(); // the category buttons have arrived
    // Hand edits found in the sheet (shown to both users - owner, 21-Dec-2026).
    // + a one-time notice, e.g. the other user changed the default currency (Step 8.2).
    const message = [takeUnfinishedSaves(), data.notice, data.syncMessage].filter(Boolean).join(' ');
    if (message) showBanner(message, ''); else hideBanner();
    if (sentenceFromLink && !readAtOnce) { $('sentence').value = sentenceFromLink; checkSentence(); }
  });
}

// ---------------------------------------------------------------------------
// Automatic update (owner, 22-Dec-2026). GitHub lets the phone keep a copy of the page for up to 10 minutes,
// and the home-screen app can stay open for days - so a phone could keep running an OLD version after an update.
// When the page opens, and each time it comes back to the screen, it quietly asks GitHub for the page itself
// (never a kept copy). If a newer version is out, the page reloads once - but only when nothing is going on:
// no Siri sentence, no text in the box, no card waiting, no save still finishing. Otherwise the next open does it.
// ---------------------------------------------------------------------------
const UPDATE_CHECK_EVERY_SECONDS = 60;
const RELOADED_FOR_KEY = STORAGE_PREFIX + 'expenseTrackerReloadedFor'; // the version we already reloaded for (never loop)
let lastUpdateCheck = 0;

function checkForNewerPage() {
  if (!PAGE_VERSION) return;
  if (Date.now() - lastUpdateCheck < UPDATE_CHECK_EVERY_SECONDS * 1000) return;
  lastUpdateCheck = Date.now();
  // A different address every time + no-store = GitHub's latest page, never a kept copy.
  fetch(window.location.pathname + '?check=' + Date.now(), { cache: 'no-store' })
    .then(function (response) { return response.text(); })
    .then(function (html) {
      const found = html.match(/app\.js\?v=([^"'&]+)/);
      if (!found || found[1] === PAGE_VERSION || !safeToReload()) return;
      if (sessionStorage.getItem(RELOADED_FOR_KEY) === found[1]) return; // reloaded for it already: do not loop
      sessionStorage.setItem(RELOADED_FOR_KEY, found[1]);
      window.location.replace(window.location.pathname + '?fresh=' + encodeURIComponent(found[1]));
    })
    .catch(function () { /* no connection: try again next time */ });
}

/** True when reloading loses nothing: no Siri sentence, empty text box, every card saved, no save still finishing. */
function safeToReload() {
  return !sentenceFromLink && !$('sentence').value.trim() &&
    state.cards.every(function (card) { return card.status === 'saved'; }) &&
    Object.keys(readSending()).length === 0 &&
    Object.keys(entriesState.editing).length === 0 && $('notePopup').classList.contains('hidden');
}

// ---------------------------------------------------------------------------
// Sign in with Google (Google Identity Services, loaded in index.html)
// ---------------------------------------------------------------------------

function showSignIn() {
  $('starting').classList.add('hidden');
  $('app').classList.add('hidden');
  $('signInScreen').classList.remove('hidden');
  const draw = function () {
    google.accounts.id.initialize({ client_id: CONFIG.googleClientId, callback: onGoogleSignIn });
    google.accounts.id.renderButton($('googleButton'), { theme: 'filled_blue', size: 'large', text: 'signin_with' });
  };
  // The Google script loads in the background; wait for it if needed.
  if (window.google && google.accounts) draw(); else window.addEventListener('load', draw);
}

/** Google signed the person in: swap Google's token for our session token (checked by the API). */
function onGoogleSignIn(response, attempt) {
  attempt = attempt || 0;
  $('signInMessage').textContent = attempt ? 'Connecting…' : 'Checking…';
  postToApi({ action: 'signIn', idToken: response.credential }).then(function (answer) {
    if (!answer.ok) { $('signInMessage').textContent = answer.error; return; }
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(answer.result));
    $('signInMessage').textContent = '';
    startApp();
  }).catch(function (problem) {
    // Signing in saves nothing but a session, so it is safe to try again (same waits as callServer).
    if (attempt < RETRY_WAIT_SECONDS.length) {
      setTimeout(function () { onGoogleSignIn(response, attempt + 1); }, RETRY_WAIT_SECONDS[attempt] * 1000);
      return;
    }
    $('signInMessage').textContent = 'No connection (' + (problem && problem.message ? problem.message : 'unknown') + ') - please try again.';
  });
}

/** { sessionToken, userName, expiresAt } or null. */
function readSession() {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY) || 'null');
    return session && session.expiresAt > Date.now() ? session : null;
  } catch (problem) {
    return null;
  }
}

/** The server renewed the session (every use = 30 more days, owner 21-Dec-2026): keep the new date here too. */
function keepSessionUntil(expiresAt) {
  const session = readSession();
  if (!session) return;
  session.expiresAt = expiresAt;
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

function signOut() {
  const session = readSession();
  localStorage.removeItem(SESSION_STORAGE_KEY);
  localStorage.removeItem(HISTORY_STORAGE_KEY); // the History numbers kept on the phone go with the sign-in
  if (session) postToApi({ action: 'signOut', sessionToken: session.sessionToken });
  showSignIn();
}

// ---------------------------------------------------------------------------
// Talking to the server
// ---------------------------------------------------------------------------

/**
 * Sends one request to the Apps Script API. The body is sent as plain text (not "application/json") on purpose:
 * that keeps it a "simple" request, which Google's servers accept from another website.
 */
function postToApi(body) {
  // keepalive: the request is still sent and finished if the app is closed or put away right after a tap
  // (owner, 21-Dec-2026: "if the button is clicked and he comes out of the app, it should still be processed").
  // Used ONLY for actions that change something (SAVING_ACTIONS); reads don't need it, and Safari is less
  // reliable with it while the page is still opening (e.g. straight after Siri). Browsers allow it up to 64 KB.
  const text = JSON.stringify(body);
  const saving = SAVING_ACTIONS.indexOf(body.action) !== -1;
  const keepalive = saving && text.length < 60000;
  // Give up after a while, so the page can never hang on "Loading…" (the error is shown instead).
  const seconds = saving ? SAVE_TIMEOUT_SECONDS : READ_TIMEOUT_SECONDS;
  const stopper = new AbortController();
  const timer = setTimeout(function () { stopper.abort(); }, seconds * 1000);
  return fetch(CONFIG.apiUrl, { method: 'POST', body: text, keepalive: keepalive, signal: stopper.signal })
    .then(function (response) { return response.json(); })
    .catch(function (problem) {
      throw problem && problem.name === 'AbortError' ? new Error('no answer after ' + seconds + ' s') : problem;
    })
    .finally(function () { clearTimeout(timer); });
}

/** Calls an API action; onSuccess gets its result. Errors are shown in the banner (and onFailure, if given). */
function callServer(action, args, onSuccess, onFailure, attempt) {
  attempt = attempt || 0;
  const session = readSession();
  const fail = function (message) {
    showBanner(message, 'bad');
    if (onFailure) onFailure(new Error(message));
  };
  if (!session) { showSignIn(); return; }
  postToApi({ action: action, args: args, sessionToken: session.sessionToken })
    .then(function (answer) {
      if (answer.ok) {
        if (answer.sessionExpiresAt) keepSessionUntil(answer.sessionExpiresAt);
        // A mistake in the page's own code while handling the answer is NOT a connection problem:
        // say what it is, and do not send the request again (it already worked on the server).
        try { onSuccess(answer.result); } catch (problem) { fail('Page problem: ' + problem.message + ' - please close the app and open it again.'); }
        return;
      }
      if (answer.signInAgain) { localStorage.removeItem(SESSION_STORAGE_KEY); showSignIn(); }
      fail(answer.error);
    })
    .catch(function (problem) {
      if (SAFE_TO_RETRY.indexOf(action) !== -1 && attempt < RETRY_WAIT_SECONDS.length) {
        showBanner('Connecting…', '');
        setTimeout(function () { callServer(action, args, onSuccess, onFailure, attempt + 1); }, RETRY_WAIT_SECONDS[attempt] * 1000);
        return;
      }
      // The browser's own reason (e.g. "Load failed") is shown too, to help find the cause.
      fail('No connection to the server (' + (problem && problem.message ? problem.message : 'unknown') + ') - please try again.');
    });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** kind: '' (neutral), 'good' or 'bad'. One banner under the header, seen on every tab. */
function showBanner(text, kind) {
  $('banner').textContent = text;
  $('banner').className = 'banner' + (kind ? ' ' + kind : '');
}
function hideBanner() {
  $('banner').className = 'banner hidden';
}

// ---------------------------------------------------------------------------
// Voice (owner, 21-Dec-2026, option C): the 🎤 Speak button opens the keyboard and asks you to tap the
// KEYBOARD's own 🎤 (Apple dictation - works every time; set the iPhone's dictation language to English (India)).
// Why not the page's own listening: iPhone Safari's speech recognition worked only once per page (owner test,
// even after fresh listeners, resets and time-outs). A web page cannot switch the keyboard's 🎤 on by itself,
// so this is one extra tap. The text is checked automatically 1.5 s after it stops changing (below).
// (Options kept for later, if the owner wants to revisit: run the Siri Shortcut from the button, or have
// Gemini write down a recording - see PROJECT.md decision log, 21-Dec-2026.)
// ---------------------------------------------------------------------------

const SPEAK_HINT = 'Now tap 🎤 on the keyboard and speak - e.g. dinner 45 and grab 12 yesterday';

function setUpMic() {
  $('mic').classList.remove('hidden');
  $('mic').addEventListener('click', function () {
    $('sentence').placeholder = SPEAK_HINT;
    $('sentence').focus(); // opens the keyboard (allowed because it comes straight from a tap)
  });
}

// ---------------------------------------------------------------------------
// Automatic check (owner, 21-Dec-2026): once the text has stopped changing for AUTO_CHECK_SECONDS,
// it is checked without pressing Check. Every new letter or dictated word starts the wait again.
// Owner 21-Dec-2026: 1.5 seconds (was 3).
// ---------------------------------------------------------------------------
const AUTO_CHECK_SECONDS = 1.5;
let autoCheckTimer = null;

function startAutoCheck() {
  stopAutoCheck();
  if (!$('sentence').value.trim()) return;
  $('check').textContent = 'Checking…';
  autoCheckTimer = setTimeout(checkSentence, AUTO_CHECK_SECONDS * 1000);
}

function stopAutoCheck() {
  clearTimeout(autoCheckTimer);
  $('check').textContent = 'Check now';
}

// ---------------------------------------------------------------------------
// Checking a sentence -> cards (newest on top)
// ---------------------------------------------------------------------------

function checkSentence() {
  stopAutoCheck();
  const sentence = $('sentence').value.trim();
  if (!sentence) { showBanner('Please say or type an expense first.', 'bad'); return; }
  hideBanner();
  // Step 8.5: read on the phone (milliseconds). Only if the reader is not available, ask the server.
  const onPhone = readOnPhone(sentence);
  if (onPhone) { showNewCards(onPhone); fillInFromServer(); return; }
  $('check').disabled = true;
  callServer('previewForPage', [sentence], function (expenses) {
    $('check').disabled = false;
    showNewCards(expenses);
  }, function () { $('check').disabled = false; });
}

/** Puts the cards for a checked sentence at the top (newest first) and clears the text box. */
function showNewCards(expenses) {
  $('sentence').value = '';
  $('sentence').blur(); // closes the iPhone keyboard so the first card is in view
  const newCards = expenses.map(function (expense, index) {
    return makeCard(expense, index + 1, expenses.length);
  });
  // Saved cards are cleared when a new sentence is checked; cards still waiting stay, below the new ones.
  const waiting = state.cards.filter(function (card) { return !isFinished(card); });
  state.cards = newCards.concat(waiting);
  draw();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Reading sentences on the phone (Step 8.5, owner: a card in under 1 second). The reader is the SAME code as
// the server's (apps-script/PhoneReader.js), downloaded after sign-in - never on GitHub - and kept on the
// phone until it changes. The server is then only asked for an exchange rate (other currencies) or for
// Gemini (no keyword matched); the card appears at once and those parts fill in a moment later.
// ---------------------------------------------------------------------------
const READER_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerReader'; // { version, code }

const READER_DATA_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerReaderData'; // keywords etc. from the last start-up (Step 8.6)
const CATEGORIES_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerCategories';   // category buttons + date limits from the last start-up

/**
 * Uses the phone's copy of the reader if it is the current version, otherwise downloads it once.
 * whenReady (optional) is called once the reader is running.
 */
function loadPhoneReader(whenReady) {
  const wanted = state.readerData && state.readerData.version;
  if (!wanted) return;
  const kept = readKept(READER_STORAGE_KEY);
  if (kept && kept.version === wanted && startReader(kept.code)) { if (whenReady) whenReady(); return; }
  callServer('getPhoneReader', [], function (download) {
    if (!startReader(download.code)) return;
    try { localStorage.setItem(READER_STORAGE_KEY, JSON.stringify(download)); } catch (problem) { /* phone storage full: download again next time */ }
    if (whenReady) whenReady();
  });
}

/** Something kept on the phone (localStorage), or null. */
function readKept(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (problem) { return null; }
}

/** Keeps the start-up's keywords etc. on the phone, so the next Siri sentence can be read before the server answers. */
function keepReaderData(readerData) {
  if (!readerData) return;
  try { localStorage.setItem(READER_DATA_STORAGE_KEY, JSON.stringify(readerData)); } catch (problem) { /* storage full: no instant card next time */ }
}

/**
 * Keeps the category buttons (names + short labels such as "Fashion") and the date limits on the phone, so an
 * instant Siri card shows its category and buttons straight away too (owner test: they waited for the server).
 */
function keepCategories(data) {
  try {
    localStorage.setItem(CATEGORIES_STORAGE_KEY, JSON.stringify({
      categories: data.categories, firstDateInput: data.firstDateInput, lastDateInput: data.lastDateInput }));
  } catch (problem) { /* storage full: buttons appear after start-up instead */ }
}

/**
 * Step 8.6 (owner, 21-Dec-2026): reads the Siri sentence straight away with the reader and keywords kept on the
 * phone from last time. Returns false (the sentence is then checked after start-up, as before) when they are
 * missing or do not belong together. The cards are re-checked with the fresh data by refreshEarlyCards.
 */
function checkSiriSentenceAtOnce(sentence) {
  const keptReader = readKept(READER_STORAGE_KEY);
  const keptData = readKept(READER_DATA_STORAGE_KEY);
  const keptCategories = readKept(CATEGORIES_STORAGE_KEY);
  if (!keptReader || !keptData || !keptCategories || keptReader.version !== keptData.version) return false;
  if (!startReader(keptReader.code)) return false;
  state.readerData = keptData;
  state.categories = keptCategories.categories;
  state.firstDateInput = keptCategories.firstDateInput;
  state.lastDateInput = keptCategories.lastDateInput;
  const expenses = readOnPhone(sentence);
  if (!expenses) return false;
  // Saved at once ("Done"), but the SERVER reads these again with the latest keywords before writing them
  // (recheckCategory_ in WebApp.js) - the kept keywords may be a little out of date.
  expenses.forEach(function (expense) { expense.readWithKeptKeywords = true; });
  showNewCards(expenses);
  state.earlyCheck = { sentence: sentence, keys: state.cards.slice(0, expenses.length).map(function (card) { return card.key; }), summary: readingSummary(expenses) };
  fillInFromServer(true); // rates now; Gemini only after the fresh keywords (they may already know the word)
  return true;
}

/**
 * Once the fresh start-up data is in: reads the Siri sentence again. Only if the result is different (e.g. a new
 * keyword) AND nobody has touched those cards yet, they are quietly replaced (owner, 21-Dec-2026).
 */
function refreshEarlyCards() {
  const early = state.earlyCheck;
  state.earlyCheck = null;
  if (!early) return;
  const fresh = readOnPhone(early.sentence);
  if (fresh && readingSummary(fresh) !== early.summary) {
    const cards = early.keys.map(function (key) { return state.cards.find(function (card) { return card.key === key; }); });
    const untouched = cards.every(function (card) { return card && card.status === 'open' && !card.touched && !card.editing; });
    if (untouched) {
      state.cards = state.cards.filter(function (card) { return early.keys.indexOf(card.key) === -1; });
      showNewCards(fresh);
    }
  }
  fillInFromServer(); // now Gemini too, for any card still without a category
}

/** What matters in a reading, to tell whether a fresh reading differs. */
function readingSummary(expenses) {
  return JSON.stringify(expenses.map(function (e) { return [e.amount, e.currency, e.category, e.date, e.note, e.error || '']; }));
}

/** Turns the reader code into functions. Returns false (and the page keeps using the server) if it fails. */
function startReader(code) {
  try {
    state.reader = new Function('return ' + code)();
    return true;
  } catch (problem) {
    state.reader = null;
    localStorage.removeItem(READER_STORAGE_KEY);
    return false;
  }
}

/** The cards for a sentence, read on the phone - the same fields the server would send. null = not possible. */
function readOnPhone(sentence) {
  if (!state.reader || !state.readerData) return null;
  const data = state.readerData;
  const context = {
    now: new Date(),
    keywords: data.keywords,
    categoryNames: data.categoryNames,
    currencyHistory: data.currencyHistory.map(function (row) { return { from: new Date(row.from), currency: row.currency }; }),
  };
  try {
    return state.reader.parseExpenseSentence(sentence, context).map(function (expense) {
      const card = JSON.parse(JSON.stringify(expense)); // dates become text, exactly as the server sends them
      card.rate = null;
      card.sgdExact = null;
      card.sgdForSheet = null;
      if (!card.error) {
        const rate = card.currency === 'SGD' ? 1 : state.rates[card.currency];
        if (rate) applyRate(card, rate); else card.waitingForRate = true;   // fetched by fillInFromServer
        if (!card.category) card.askingGemini = true;                       // asked by fillInFromServer
      }
      return state.reader.addCardText(card);
    });
  } catch (problem) {
    return null; // something unexpected: the server reads it instead
  }
}

/** Amount in SGD from the rate; what goes into Track is rounded UP to a whole number (as on the server). */
function applyRate(expense, rate) {
  expense.rate = rate;
  expense.sgdExact = expense.amount * rate;
  expense.sgdForSheet = state.reader.roundForSheet(expense.sgdExact);
  expense.waitingForRate = false;
}

/**
 * For the cards just read on the phone: fetch missing exchange rates and ask Gemini where no keyword matched.
 * ratesOnly: leave Gemini for later (an early Siri card - refreshEarlyCards calls this again).
 */
function fillInFromServer(ratesOnly) {
  state.cards.forEach(function (card) {
    const expense = card.expense;
    if (expense.waitingForRate && !expense.rateAsked) {
      expense.rateAsked = true;
      callServer('rateForPage', [expense.currency], function (rate) {
        state.rates[expense.currency] = rate;
        applyRate(expense, rate);
        draw();
      }, function (problem) {
        expense.waitingForRate = false;
        expense.error = 'Could not get today\'s ' + expense.currency + ' rate: ' + problem.message;
        draw();
      });
    }
    if (expense.askingGemini && !expense.geminiAsked && !ratesOnly) {
      expense.geminiAsked = true;
      callServer('suggestCategoryForPage', [expense], function (answer) {
        expense.askingGemini = false;
        // If a category was picked by hand meanwhile, that choice wins.
        if (!expense.category) Object.assign(expense, answer);
        draw();
      }, function () { expense.askingGemini = false; draw(); });
    }
  });
}

function makeCard(expense, number, of) {
  return { key: state.nextKey++, expense: expense,
    status: 'open', editing: null, summary: '', savedId: '', number: number, of: of };
}

function removeCard(key) { state.cards = state.cards.filter(function (card) { return card.key !== key; }); draw(); }

/** A card that can be saved: not saved yet, no error. */
function isWaiting(card) { return !isFinished(card) && !card.expense.error; }

/** Saved: nothing more to do with it. */
function isFinished(card) { return card.status === 'saved'; }

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/** Small helper: makes an element with a class and text. */
function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function makeButton(text, className, onClick) {
  const button = make('button', className, text);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function draw() {
  // Saved automatically (owner, 21-Dec-2026): cards that need no question are sent before anything is drawn.
  const autoSave = cardsToSaveAutomatically();
  if (autoSave.length) { sendCards(autoSave, true); return; } // sendCards draws again
  drawProgress();
  const holder = $('cards');
  holder.innerHTML = '';
  state.cards.forEach(function (card) { holder.appendChild(drawCard(card)); });
}

/**
 * The bar at the top: "1 of 3 confirmed · 2 to confirm" with Confirm all (owner, 21-Dec-2026).
 * Counts the cards from what was said (not errors).
 */
function drawProgress() {
  const counted = state.cards.filter(function (card) { return !card.expense.error; });
  // Confirmed = saved, or sent and still saving in the background (Step 8.5).
  const sending = counted.filter(function (card) { return card.status === 'sending'; }).length;
  const saved = counted.filter(function (card) { return card.status === 'saved'; }).length + sending;
  const waiting = counted.length - saved;

  const ready = readyToConfirm().length;
  const bar = $('progress');

  bar.classList.toggle('hidden', counted.length === 0);
  bar.classList.toggle('done', counted.length > 0 && waiting === 0);
  if (waiting === 0) {
    $('progressText').textContent = '✓ All ' + counted.length + ' saved';
  } else {
    const noCategory = waiting - ready;
    $('progressText').textContent = saved + ' of ' + counted.length + ' saved · ' + waiting + ' to confirm' +
      (noCategory ? ' (' + noCategory + ' need' + (noCategory === 1 ? 's' : '') + ' a category)' : '');
  }
  const confirmAllButton = $('confirmAll');
  confirmAllButton.classList.toggle('hidden', ready < 2);
  confirmAllButton.textContent = 'Confirm all (' + ready + ')';
  confirmAllButton.disabled = state.cards.some(function (card) { return card.status === 'busy'; });
}

/** "S$45", "-S$20" (refund). */
function money(amount) { return (amount < 0 ? '-S$' : 'S$') + Math.abs(amount); }

function labelOf(categoryName) {
  const found = state.categories.find(function (c) { return c.name === categoryName; });
  return found ? found.label : categoryName;
}

/**
 * One card. Laid out so the important parts come first (owner, 21-Dec-2026):
 *   [title / amount + category]       [Confirm] [Retry]
 *                                     [✎ Amount] [✎ Date]
 *   (amount / date editor, when open)
 *   date · budget month · note
 *   category buttons
 */
function drawCard(card) {
  const expense = card.expense;
  const box = make('div', 'card');

  // Confirm tapped: "Done" at once - nothing to wait for, the app can be closed (owner, Step 8.5: no "saving…"
  // wording, so nobody thinks they must wait). It turns into "Saved" when the server has finished.
  if (card.status === 'sending') {
    box.classList.add('sending');
    box.appendChild(make('div', 'success', '✓ Done · ' + money(expense.sgdForSheet) + ' · ' + labelOf(expense.category) +
      (card.auto ? ' · saved automatically' : '')));
    return box;
  }


  // Saved (the server confirmed it): one short line, the month total, and how long it took (for testing).
  if (card.status === 'saved') {
    box.classList.add('saved');
    box.appendChild(make('div', 'success', '✓ Saved ' + money(expense.sgdForSheet) + ' · ' + labelOf(expense.category) +
      ' · ' + expense.budgetMonth.label.split('-')[0] + '  (' + card.savedId + ')' + (card.took ? ' · took ' + card.took + ' s' : '') +
      (card.auto ? ' · automatically' : '')));
    box.appendChild(make('div', 'details', card.summary));
    if (card.timings) box.appendChild(make('div', 'details', 'Server steps: ' + card.timings));
    if (card.auto) box.appendChild(make('div', 'details', 'Saved automatically. If it is wrong, remove it from the 📋 Entries tab.'));
    return box;
  }

  const title = card.of > 1 ? 'Expense ' + card.number + ' of ' + card.of : 'Expense';
  const hasAmount = expense.amount !== null && expense.amount !== undefined;

  // Top line: what it is, and the buttons.
  const top = make('div', 'cardTop');
  const what = make('div');
  // Title + "✕ Remove": drop this card without saving it (owner, 21-Dec-2026).
  const titleLine = make('div', 'cardTitle', title + '  ');
  if (card.status === 'open') {
    titleLine.appendChild(makeButton('✕ Remove', 'link', function () { removeCard(card.key); }));
  }
  what.appendChild(titleLine);
  if (hasAmount) {
    // Another currency read on the phone: the SGD amount fills in when today's rate arrives (Step 8.5).
    const amountLine = make('div', 'amount', (expense.waitingForRate ? expense.amount + ' ' + expense.currency + ' → S$…' : money(expense.sgdForSheet)) + ' ');
    if (expense.category) amountLine.appendChild(make('span', 'category', labelOf(expense.category)));
    else amountLine.appendChild(make('span', 'pick', 'Pick a category ↓'));
    what.appendChild(amountLine);
  }
  top.appendChild(what);
  top.appendChild(drawTopButtons(card));
  box.appendChild(top);
  // The small editor opened by "Change amount" / "Change date" appears right under the top line.
  if (card.editing === 'amount') box.appendChild(drawAmountEditor(card));
  if (card.editing === 'date') box.appendChild(drawDateEditor(card));

  // The last save did not go through (Step 8.5): say why; Confirm tries again.
  if (card.saveError) {
    box.classList.add('error');
    box.appendChild(make('div', 'problem', 'Not saved: ' + card.saveError + ' - tap Confirm to try again.'));
  }

  if (expense.error) {
    box.classList.add('error');
    box.appendChild(make('div', 'problem', expense.error));
    if (expense.note) box.appendChild(make('div', 'details', 'Said: ' + expense.note));
  }

  if (hasAmount) {
    const parts = [expense.dateText, expense.monthText].filter(Boolean);
    box.appendChild(make('div', 'details', parts.join(' · ')));
    if (expense.currency !== 'SGD' && !expense.waitingForRate) {
      box.appendChild(make('div', 'details', expense.amount + ' ' + expense.currency + ' × ' +
        Number(expense.rate).toFixed(4) + ' = ' + Number(expense.sgdExact).toFixed(2) + ' SGD (rounded up)'));
    }
    if (expense.note) box.appendChild(make('div', 'details', 'Note: ' + expense.note));
    if (expense.amountUncertain) box.appendChild(make('div', 'warning', '⚠ More than one number was said - check the amount.'));
    if (expense.placeToCheck) box.appendChild(make('div', 'warning', 'Place "' + expense.placeToCheck + '" not recognised - check the category.'));
    // Step 7: the category was suggested by Gemini (keywords could not decide) - say so, so it gets a second look.
    if (expense.categorySource === 'gemini') {
      box.appendChild(make('div', 'gemini', '✨ Category suggested by Gemini' +
        (expense.geminiConfidence === 'high' ? '' : ' (' + expense.geminiConfidence + ' confidence - please check)')));
    }
    if (expense.geminiProblem && !expense.category) box.appendChild(make('div', 'details', 'Gemini: ' + expense.geminiProblem));
    if (expense.askingGemini && !expense.category) box.appendChild(make('div', 'gemini', '✨ Asking Gemini for the category…'));
  }

  if (!expense.error) box.appendChild(drawCategoryButtons(card));
  return box;
}

/**
 * Top-right corner: Confirm + Retry, and under them
 * the "✎ Amount" and "✎ Date" buttons.
 */
function drawTopButtons(card) {
  const corner = make('div', 'corner');
  const buttons = make('div', 'topButtons');
  corner.appendChild(buttons);
  const expense = card.expense;
  const busy = card.status === 'busy';

  if (!expense.error) {
    const save = makeButton(busy ? 'Saving…' : 'Confirm', 'primary', function () { saveCard(card); });
    save.disabled = busy || !expense.category || expense.waitingForRate;
    buttons.appendChild(save);
  }
  // Retry: drop this card and put what was said back in the box, to say or type it again.
  const retry = makeButton('Retry', 'secondary', function () {
    $('sentence').value = expense.note || expense.sentence || '';
    removeCard(card.key);
    $('sentence').focus();
  });
  retry.disabled = busy;
  buttons.appendChild(retry);
  if (expense.amount !== null && expense.amount !== undefined) {
    const changes = make('div', 'topButtons');
    changes.appendChild(makeButton('✎ Amount', 'secondary small', function () { toggleEditor(card, 'amount'); }));
    changes.appendChild(makeButton('✎ Date', 'secondary small', function () { toggleEditor(card, 'date'); }));
    corner.appendChild(changes);
  }
  return corner;
}

function toggleEditor(card, name) {
  card.editing = card.editing === name ? null : name;
  draw();
}

function drawAmountEditor(card) {
  const editor = make('div', 'editor');
  const input = make('input');
  input.type = 'number';
  input.inputMode = 'decimal';
  input.step = 'any';
  input.value = Math.abs(card.expense.amount);
  editor.appendChild(input);
  editor.appendChild(make('span', 'details', card.expense.currency + (card.expense.isRefund ? ' (refund)' : '')));
  editor.appendChild(makeButton('Apply', 'primary small', function () { updateCard(card, { amount: input.value }); }));
  setTimeout(function () { input.focus(); input.select(); }, 0);
  return editor;
}

function drawDateEditor(card) {
  const editor = make('div', 'editor');
  const input = make('input');
  input.type = 'datetime-local';
  input.min = state.firstDateInput;
  input.max = state.lastDateInput;
  input.value = card.expense.dateInput || '';
  editor.appendChild(input);
  editor.appendChild(makeButton('Apply', 'primary small', function () { updateCard(card, { dateInput: input.value }); }));
  return editor;
}

/** All categories as buttons (wrapped, no scrolling); one tap changes the category. */
function drawCategoryButtons(card) {
  const tags = make('div', 'tags');
  state.categories.forEach(function (category) {
    const chosen = card.expense.category === category.name;
    tags.appendChild(makeButton(category.label, 'tag' + (chosen ? ' chosen' : ''), function () {
      if (chosen || card.status !== 'open') return;
      card.expense.category = category.name;
      card.touched = true; // picked by hand: never replaced by refreshEarlyCards
      card.expense.categoryReason = 'You chose it';
      card.expense.categorySource = 'user'; // no longer Gemini's suggestion
      draw();
    }));
  });
  return tags;
}

// ---------------------------------------------------------------------------
// Card actions
// ---------------------------------------------------------------------------

/** Sends a changed amount or date to the server, which recalculates SGD and the budget month. */
function updateCard(card, changes) {
  card.touched = true;
  card.status = 'busy';
  draw();
  callServer('updateCardForPage', [card.expense, changes], function (updated) {
    card.expense = updated;
    card.status = 'open';
    card.editing = null;
    draw();
  }, function () { card.status = 'open'; draw(); });
}

/**
 * Saves one card (Step 8.5, owner: Confirm took ~10 s). The card shows "✓ Done" at once, so you
 * can carry on or close the app; the request still finishes (keepalive). When the server answers, the card
 * becomes "✓ Saved … · took N s", or opens again with the reason in red.
 */
function saveCard(card) {
  startSending([card]);
  callServer('saveFromPage', [card.expense], function (saved) { markSaved(card, saved); }, function (problem) { markNotSaved(card, problem.message); });
}

/** Confirm all (Step 8.5): every ready card in ONE request - the server does its checks once, not per card. */
function confirmAll() {
  const cards = readyToConfirm();
  if (!cards.length) return;
  sendCards(cards, false);
}

/**
 * Saves cards: one card with saveCard, several in ONE request. auto = saved without a tap (shown as
 * "saved automatically", with where to remove a wrong one).
 */
function sendCards(cards, auto) {
  cards.forEach(function (card) { card.autoTried = true; card.auto = auto; });
  if (cards.length === 1) { saveCard(cards[0]); return; }
  startSending(cards);
  callServer('saveManyFromPage', [cards.map(function (card) { return card.expense; })], function (results) {
    results.forEach(function (result, index) {
      if (result.ok) markSaved(cards[index], result.saved); else markNotSaved(cards[index], result.error);
    });
  }, function (problem) {
    cards.forEach(function (card) { markNotSaved(card, problem.message); });
  });
}

function startSending(cards) {
  hideBanner();
  cards.forEach(function (card) {
    card.status = 'sending';
    card.saveError = '';
    card.sentAt = Date.now();
    rememberSending(card);
  });
  draw();
}

function markSaved(card, saved) {
  forgetSending(card);
  card.status = 'saved';
  card.savedId = saved.id;
  card.expense.sgdForSheet = saved.sgdAmount;
  card.expense.category = saved.category; // the server may have used a newer keyword's category (instant Siri card)
  card.summary = saved.summary;
  card.timings = saved.timings || '';
  card.took = ((Date.now() - card.sentAt) / 1000).toFixed(1);
  draw();
}

function markNotSaved(card, reason) {
  forgetSending(card);
  card.status = 'open';
  card.saveError = reason;
  draw();
}

// Saves and removes still waiting for the server are listed on the phone (localStorage). If the app is closed
// before the answer comes, the next start says so - they most likely went through, but it is worth a look
// (owner, Step 8.5).
const SENDING_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerSavesInProgress';
let unfinishedCounter = 0;

function readSending() {
  try { return JSON.parse(localStorage.getItem(SENDING_STORAGE_KEY) || '{}'); } catch (problem) { return {}; }
}
/** Adds "what" (e.g. "S$45 Eat out", "removing S$12 Grab") to the list; returns its key for forgetUnfinished. */
function rememberUnfinished(what) {
  const key = Date.now() + '-' + (unfinishedCounter++);
  const sending = readSending();
  sending[key] = what;
  localStorage.setItem(SENDING_STORAGE_KEY, JSON.stringify(sending));
  return key;
}
function forgetUnfinished(key) {
  const sending = readSending();
  delete sending[key];
  localStorage.setItem(SENDING_STORAGE_KEY, JSON.stringify(sending));
}
function rememberSending(card) { card.sendingKey = rememberUnfinished(money(card.expense.sgdForSheet) + ' ' + labelOf(card.expense.category)); }
function forgetSending(card) { forgetUnfinished(card.sendingKey); }

/** Called at start-up: the message about changes left unanswered last time ('' if none); the list is cleared. */
function takeUnfinishedSaves() {
  const sending = readSending();
  const left = Object.keys(sending).map(function (key) { return sending[key]; });
  localStorage.removeItem(SENDING_STORAGE_KEY);
  if (!left.length) return '';
  return left.length + ' change' + (left.length === 1 ? ' was' : 's were') + ' still finishing when the app was closed (' +
    left.join(', ') + '). They most likely went through - please check the Entries tab.';
}

// ---------------------------------------------------------------------------
// Saved automatically (owner, 21-Dec-2026): an expense is saved as soon as it is read - no Confirm - unless
//   - it has no category (no keyword, and Gemini could not suggest one), or
//   - Gemini suggested it with LOW confidence, or
//   - the sentence has a problem (no amount, date outside the budget year, …: shown, nothing saved).
// Everything else is saved at once, also several expenses in one sentence and other currencies (once today's
// rate is in). A wrong entry is removed from the Entries tab (owner: no Undo button on the card).
// A card that was asked about is confirmed by hand, as before; a failed automatic save is not tried again by
// itself (the card opens with the reason and a Confirm button).
// ---------------------------------------------------------------------------

/** The cards that can be saved now without asking. */
function cardsToSaveAutomatically() {
  return state.cards.filter(function (card) {
    const expense = card.expense;
    return card.status === 'open' && !card.autoTried && !card.touched && !card.editing &&
      !expense.error && expense.category && !expense.waitingForRate && !expense.askingGemini &&
      !(expense.categorySource === 'gemini' && expense.geminiConfidence === 'low');
  });
}

/** New cards that can be confirmed now (a category is picked). */
function readyToConfirm() {
  return state.cards.filter(function (card) {
    return isWaiting(card) && card.status === 'open' && card.expense.category && !card.expense.waitingForRate;
  });
}


// ---------------------------------------------------------------------------
// Tabs (Step 8.4): ➕ Add · 📋 Entries · ⚙ Settings, chosen from the bar at the bottom.
// ---------------------------------------------------------------------------

const TABS = { add: 'addView', entries: 'entriesView', history: 'historyView', settings: 'settingsView' };
const TAB_BUTTONS = { add: 'tabAdd', entries: 'tabEntries', history: 'tabHistory', settings: 'tabSettings' };

/** Shows one tab; Entries, History and Settings load fresh data each time they are opened. */
function showTab(name) {
  Object.keys(TABS).forEach(function (tab) {
    $(TABS[tab]).classList.toggle('hidden', tab !== name);
    $(TAB_BUTTONS[tab]).classList.toggle('chosen', tab === name);
  });
  hideBanner();
  window.scrollTo(0, 0);
  if (name === 'entries') loadDay(entriesState.day || todayInput());
  if (name === 'history') loadHistory();
  if (name === 'settings') loadSettings();
}

// ---------------------------------------------------------------------------
// 📋 Entries tab (Step 8.4, owner 21-Dec-2026): the entries ADDED on one day (not their expense date),
// both users', newest first. Each shows amount · category · added by · expense date, with Edit and
// Remove always visible; tapping the entry shows the rest (note, what was said, …). Any day can be chosen.
//
// Edit (owner, 22-Dec-2026, pilot fix 1): opens at once UNDER the entry, on this tab (no server wait - each entry
// comes with its card). Several entries can be open. Amount, date and category are changed in place; the note
// in a pop-up with a bigger text box and 🎤. Save shows "✓ Done" at once; the server finishes in the background.
// ---------------------------------------------------------------------------

const entriesState = {
  day: '',      // 'yyyy-MM-dd'
  open: {},     // { id: true } for entries whose details are shown
  editing: {},  // { id: draft } entries with the editor open; draft = { amount, dateInput, note, category, problem }
  saving: {},   // { id: 'S$40 · Fuel' } changes sent, the server still finishing
  answer: null, // the last list from the server, to draw again after a change on the page
};

/** Today on this phone as 'yyyy-MM-dd'. */
function todayInput() {
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}

/** The day 'yyyy-MM-dd' moved by `days` (−1 = the day before). */
function shiftDay(day, days) {
  const date = new Date(day + 'T12:00');
  date.setDate(date.getDate() + days);
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function loadDay(day) {
  if (!day) return;
  if (day !== entriesState.day) { entriesState.open = {}; entriesState.editing = {}; }
  entriesState.day = day;
  $('dayInput').value = day;
  $('dayInput').max = todayInput();
  $('dayNext').disabled = day >= todayInput();
  $('dayToday').classList.toggle('hidden', day === todayInput());
  showEntriesLoading(true);
  callServer('listEntriesForDay', [day], drawDay, function () { showEntriesLoading(false); });
}

/** While the list loads (owner, pilot fix 1): the old list is dimmed, "Loading…" in the middle of the screen. */
function showEntriesLoading(loading) {
  $('entriesList').classList.toggle('loading', loading);
  $('entriesLoading').classList.toggle('hidden', !loading);
}

function drawDay(answer) {
  if (answer.day !== entriesState.day) return; // an older answer arriving after the user moved on
  showEntriesLoading(false);
  entriesState.answer = answer;
  // An editor stays open only while its entry is still there (it may have been removed on the other phone).
  Object.keys(entriesState.editing).forEach(function (id) {
    if (!answer.entries.some(function (entry) { return entry.id === id; })) delete entriesState.editing[id];
  });
  drawEntries();
}

/** Draws the day's list again from the last answer (after Edit, a category tap, Save, …). */
function drawEntries() {
  const answer = entriesState.answer;
  if (!answer) return;
  const count = answer.entries.length;
  $('dayTotal').textContent = count ? count + ' entr' + (count === 1 ? 'y' : 'ies') + ' added · ' + money(answer.total) : 'Nothing added on this day.';
  const list = $('entriesList');
  list.innerHTML = '';
  answer.entries.forEach(function (entry) { list.appendChild(entryBox(entry)); });
}

/** One entry: summary + Edit / Remove on top; details below when tapped; the editor below that when open. */
function entryBox(entry) {
  const box = make('div', 'entry');

  // A change was saved: "Done" at once (like Confirm); the list is loaded again when the server has finished.
  if (entriesState.saving[entry.id]) {
    box.classList.add('fading');
    box.appendChild(make('div', 'success', '✓ Done · ' + entriesState.saving[entry.id] + ' · saving the change…'));
    return box;
  }

  const top = make('div', 'entryTop');

  const text = make('div', 'entryText');
  text.appendChild(make('div', 'entryMain', money(entry.sgdAmount) + ' · ' + labelOf(entry.category)));
  text.appendChild(make('div', 'entryDetail', 'by ' + entry.loggedBy + ' · expense ' + entry.expenseDate));
  text.addEventListener('click', function () {
    if (entriesState.open[entry.id]) delete entriesState.open[entry.id]; else entriesState.open[entry.id] = true;
    more.classList.toggle('hidden', !entriesState.open[entry.id]);
  });

  const side = make('div', 'entrySide');
  // Edit opens the editor under the entry; tapped again it closes it - an entry is never open twice (pilot fix 1).
  const editing = entriesState.editing[entry.id];
  side.appendChild(makeButton(editing ? 'Close' : 'Edit', 'secondary small' + (editing ? ' chosen' : ''), function () { toggleEntryEditor(entry); }));
  const remove = makeButton('Remove', 'danger small', function () {
    if (!remove.classList.contains('confirming')) {
      remove.classList.add('confirming');
      remove.textContent = 'Confirm remove';
      return;
    }
    // Like Confirm (owner, Step 8.5): "✓ Done" at once, nothing to wait for - the server finishes it even if the
    // app is closed (keepalive). When it has, the entry leaves the list and the banner says "Removed".
    const what = money(entry.sgdAmount) + ' ' + labelOf(entry.category);
    const unfinishedKey = rememberUnfinished('removing ' + what);
    side.innerHTML = '';
    side.appendChild(make('span', 'success', '✓ Done'));
    box.classList.add('fading');
    callServer('removeEntry', [entry.id], function (result) {
      forgetUnfinished(unfinishedKey);
      showBanner('Removed: ' + what + ' (' + entry.id + ')' +
        (result.logOnly ? ' - the amount had already been removed from the sheet, so only the Log was updated.' : ''), 'good');
      loadDay(entriesState.day);
    }, function () {
      // Not removed: put the entry back as it was (the reason is in the banner).
      forgetUnfinished(unfinishedKey);
      loadDay(entriesState.day);
    });
  });
  side.appendChild(remove);

  top.appendChild(text);
  top.appendChild(side);
  box.appendChild(top);

  // Details, shown when the entry is tapped.
  const more = make('div', 'entryMore' + (entriesState.open[entry.id] ? '' : ' hidden'));
  const detail = function (label, value) { if (value) more.appendChild(make('div', 'entryDetail', label + ': ' + value)); };
  detail('Note', entry.note);
  detail('Said', entry.rawText);
  detail('Amount said', entry.original);
  detail('Category because', entry.categoryReason);
  detail('Added', entry.addedAt + (entry.source !== 'App' ? ' (' + entry.source + ')' : ''));
  detail('Entry', entry.id);
  box.appendChild(more);

  if (editing) box.appendChild(entryEditor(entry, editing));
  return box;
}

/** Edit: opens the editor with the entry as it is now; tapped again (Close): closes it without changes. */
function toggleEntryEditor(entry) {
  if (entriesState.editing[entry.id]) {
    delete entriesState.editing[entry.id];
  } else {
    const card = entry.card;
    entriesState.editing[entry.id] = {
      amount: String(Math.abs(card.amount)), dateInput: card.dateInput || '', note: card.note || '',
      category: card.category, problem: '',
    };
  }
  drawEntries();
}

/**
 * The editor under an entry (pilot fix 1, owner 22-Dec-2026):
 *   Amount [ 40 ] SGD
 *   Date   [ 22/12/2026 08:30 ]
 *   Category buttons
 *   Note: …                  [✎ Note]   (opens the note pop-up)
 *   [Save] [Cancel]
 * What is typed is kept in the draft, so the list can be drawn again without losing it.
 */
function entryEditor(entry, draft) {
  const card = entry.card;
  const panel = make('div', 'entryEditor');

  const amount = make('input');
  amount.type = 'number';
  amount.inputMode = 'decimal';
  amount.step = 'any';
  amount.value = draft.amount;
  amount.addEventListener('input', function () { draft.amount = amount.value; });
  panel.appendChild(editorRow('Amount', amount, card.currency + (card.isRefund ? ' (refund)' : '')));

  const date = make('input');
  date.type = 'datetime-local';
  date.min = state.firstDateInput;
  date.max = state.lastDateInput;
  date.value = draft.dateInput;
  date.addEventListener('input', function () { draft.dateInput = date.value; });
  panel.appendChild(editorRow('Date', date, ''));

  const tags = make('div', 'tags');
  state.categories.forEach(function (category) {
    const chosen = draft.category === category.name;
    tags.appendChild(makeButton(category.label, 'tag' + (chosen ? ' chosen' : ''), function () {
      draft.category = category.name;
      drawEntries();
    }));
  });
  panel.appendChild(tags);

  const note = make('div', 'editorRow');
  note.appendChild(make('span', 'editorLabel', 'Note'));
  note.appendChild(make('span', 'editorNote', draft.note || '-'));
  note.appendChild(makeButton('✎ Note', 'secondary small', function () {
    openNotePopup(draft.note, function (text) { draft.note = text; drawEntries(); });
  }));
  panel.appendChild(note);

  if (draft.problem) panel.appendChild(make('div', 'problem', draft.problem));

  const buttons = make('div', 'editorButtons');
  buttons.appendChild(makeButton('Save', 'primary', function () { saveEntryEdit(entry, draft); }));
  buttons.appendChild(makeButton('Cancel', 'secondary', function () { toggleEntryEditor(entry); }));
  panel.appendChild(buttons);
  return panel;
}

/** One line of the editor: label, the input, and a word after it (e.g. the currency). */
function editorRow(label, input, after) {
  const row = make('div', 'editorRow');
  row.appendChild(make('span', 'editorLabel', label));
  row.appendChild(input);
  if (after) row.appendChild(make('span', 'details', after));
  return row;
}

/**
 * Save on the editor: sends only what changed. "✓ Done" at once (owner, Step 8.5 - nothing to wait for);
 * when the server has finished, the banner says so and the list is loaded again. If it fails, the editor
 * opens again with the reason. The changed entry is saved as a new entry (the Log links it to the old one),
 * so it is listed under the day it was changed.
 */
function saveEntryEdit(entry, draft) {
  const card = entry.card;
  const changes = {};
  if (Number(draft.amount) !== Math.abs(card.amount)) changes.amount = draft.amount;
  if (draft.dateInput !== (card.dateInput || '')) changes.dateInput = draft.dateInput;
  if (draft.note.trim() !== (card.note || '').trim()) changes.note = draft.note.trim();
  const newCategory = draft.category !== card.category;

  if (!newCategory && !Object.keys(changes).length) {
    delete entriesState.editing[entry.id];
    drawEntries();
    showBanner('Nothing was changed.', '');
    return;
  }
  if (changes.amount !== undefined && !(Number(draft.amount) > 0)) {
    draft.problem = 'Please enter an amount more than 0.';
    drawEntries();
    return;
  }
  if (changes.dateInput !== undefined && !draft.dateInput) {
    draft.problem = 'Please pick a date.';
    drawEntries();
    return;
  }

  const edited = newCategory
    ? Object.assign({}, card, { category: draft.category, categoryReason: 'You chose it', categorySource: 'user' })
    : card;
  const amountText = changes.amount === undefined ? money(entry.sgdAmount)
    : (card.isRefund ? '-' : '') + (card.currency === 'SGD' ? 'S$' + Number(draft.amount) : Number(draft.amount) + ' ' + card.currency);
  const what = amountText + ' · ' + labelOf(draft.category);

  delete entriesState.editing[entry.id];
  entriesState.saving[entry.id] = what;
  const unfinishedKey = rememberUnfinished('changing ' + entry.id + ' to ' + what);
  drawEntries();

  callServer('saveEditFromPage', [entry.id, edited, changes], function (saved) {
    forgetUnfinished(unfinishedKey);
    delete entriesState.saving[entry.id];
    showBanner('Changed: ' + money(saved.sgdAmount) + ' ' + labelOf(saved.category) + ' (' + saved.id + ', was ' + entry.id + ')' +
      (entriesState.day !== todayInput() ? ' - now listed under today, the day it was changed.' : ''), 'good');
    loadDay(entriesState.day);
  }, function (problem) {
    // Not saved: the editor opens again with what was typed and the reason.
    forgetUnfinished(unfinishedKey);
    delete entriesState.saving[entry.id];
    draft.problem = 'Not saved: ' + problem.message;
    entriesState.editing[entry.id] = draft;
    drawEntries();
  });
}

// ---------------------------------------------------------------------------
// Note pop-up (owner, 22-Dec-2026, pilot fix 1): a big text box on top of the page to change an entry's note,
// with 🎤 (opens the keyboard - tap its 🎤 to speak, as on the Add tab) and Update.
// ---------------------------------------------------------------------------

const NOTE_SPEAK_HINT = 'Now tap 🎤 on the keyboard and speak the note';
let whenNoteUpdated = null; // what Update does with the new note

function openNotePopup(text, whenUpdated) {
  whenNoteUpdated = whenUpdated;
  $('noteText').value = text || '';
  $('noteText').placeholder = 'Type the note, or tap 🎤 Speak';
  $('notePopup').classList.remove('hidden');
  $('noteText').focus();
}

function closeNotePopup() {
  $('notePopup').classList.add('hidden');
  $('noteText').blur();
  whenNoteUpdated = null;
}

function setUpNotePopup() {
  $('noteMic').addEventListener('click', function () {
    $('noteText').placeholder = NOTE_SPEAK_HINT;
    $('noteText').focus();
  });
  $('noteUpdate').addEventListener('click', function () {
    const done = whenNoteUpdated;
    const text = $('noteText').value.trim();
    closeNotePopup();
    if (done) done(text);
  });
  $('noteCancel').addEventListener('click', closeNotePopup);
}

// ---------------------------------------------------------------------------
// 📊 History tab - MVP1.2 Step 4 (owner, 25/26-Dec-2026). Spent and budget per category, months side by side.
//   - Opens on this month and the previous month - the NEWEST month is the first column (owner, 26-Dec-2026), and the
//     columns stay newest first. The last numbers are kept on the phone (Step 6). Tap a month name to pick another;
//     [+ Earlier] adds the month before the earliest shown, as the last column; × removes an added month. More than 3 months scroll sideways
//     with the category names fixed.
//   - Each month has its own S$ | ₹ switch, starting in today's default currency (₹ greyed when the month has
//     no rate). The months and currencies picked are not remembered after the app restarts.
//   - A cell: the amount spent, its budget small underneath. Red = over budget, green = under or equal; with no
//     budget: red if anything was spent, grey if nothing, green for a refund. A category with no budget and no
//     spending in every shown month is hidden; the Total row (first, under the month names) adds up the shown ones.
//   - Whole numbers only, always rounded UP (away from zero for refunds); a total is the exact sum rounded up.
// The numbers come from the server's getHistoryTotals (HistoryTab.js): every month, both currencies, at once.
// Tap a cell (or a Total) for the list behind it (Step 5, below the grid code).
// ---------------------------------------------------------------------------

const historyState = {
  answer: null,     // the last getHistoryTotals answer
  months: [],       // the months shown, newest first: ['Dec-2026', 'Nov-2026']
  added: {},        // { 'Oct-2026': true } months added with [+ Earlier] (they get ×)
  currency: {},     // { 'Nov-2026': 'SGD' | 'INR' } chosen per month
  picking: null,    // the month whose name was tapped (the month list is open), or null
};

// Step 6 (26-Dec-2026): the last answer is kept on the phone, so after the app restarts the grid shows at once from it
// while the fresh numbers load quietly (about 25-130 KB; removed on sign-out). Only the numbers are kept - the months
// and currencies picked still start afresh.
const HISTORY_STORAGE_KEY = STORAGE_PREFIX + 'expenseTrackerHistory';

function loadHistory() {
  if (!historyState.answer) {
    const kept = readKeptHistory();
    if (kept) useHistoryAnswer(kept);
  }
  showHistoryLoading(!historyState.answer);
  callServer('getHistoryTotals', [], function (answer) {
    showHistoryLoading(false);
    keepHistory(answer);
    useHistoryAnswer(answer);
  }, function () { showHistoryLoading(false); });
}

/** Shows an answer (kept or fresh). A new month since the kept one (e.g. on the 25th) opens on the new month. */
function useHistoryAnswer(answer) {
  const newMonth = historyState.answer && historyState.answer.thisMonth !== answer.thisMonth;
  historyState.answer = answer;
  if (!historyState.months.length || newMonth) {
    historyState.added = {};
    openOnThisMonth(answer);
  }
  // A month no longer in the answer (e.g. after the yearly rollover) is dropped.
  historyState.months = historyState.months.filter(function (month) { return answer.byMonth[month]; });
  drawHistory();
}

function readKeptHistory() {
  try {
    const kept = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY));
    return kept && kept.byMonth && kept.months ? kept : null;
  } catch (problem) { return null; }
}

function keepHistory(answer) {
  try { localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(answer)); } catch (problem) { /* storage full: loads as before next time */ }
}

function showHistoryLoading(loading) {
  $('historyLoading').classList.toggle('hidden', !loading);
}

/** First open: the previous month and this month (just this month if it is the first one there is). */
function openOnThisMonth(answer) {
  const at = answer.months.indexOf(answer.thisMonth);
  historyState.months = at > 0 ? [answer.thisMonth, answer.months[at - 1]] : [answer.thisMonth];
}

/** The earliest month shown: the last column. */
function earliestShownMonth() {
  return historyState.months[historyState.months.length - 1];
}

/** Today's default currency, from the currency history the start-up gave the phone ('SGD' until it has arrived). */
function todaysCurrency() {
  const history = (state.readerData && state.readerData.currencyHistory) || [];
  const now = new Date();
  let currency = 'SGD';
  history.forEach(function (row) { if (new Date(row.from) <= now) currency = row.currency; });
  return currency;
}

/** The currency a month is shown in: the one chosen, else today's default - SGD when the month has no rate. */
function historyCurrencyOf(month) {
  const chosen = historyState.currency[month] || todaysCurrency();
  return chosen === 'INR' && historyState.answer.byMonth[month].inrPerSgd ? 'INR' : 'SGD';
}

// ----- Numbers -----

/**
 * Whole number, always rounded UP - away from zero, so a refund of -12.40 shows -13 (owner, 26-Dec-2026).
 * Rounded to cents first, so 1447.0000001 (a sum's leftover) stays 1447.
 */
function roundUpWhole(amount) {
  const cents = Math.round(Math.abs(amount) * 100);
  const whole = Math.ceil(cents / 100);
  return amount < 0 ? -whole : whole;
}

/** 1447 -> '1,447'; in rupees with Indian grouping: 104908 -> '1,04,908'. */
function wholeNumberText(amount, currency) {
  const whole = roundUpWhole(amount);
  const digits = String(Math.abs(whole));
  let text;
  if (currency === 'INR' && digits.length > 3) {
    text = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + digits.slice(-3);
  } else {
    text = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  return (whole < 0 ? '-' : '') + text;
}

/** Spent / budget of one category in one month, in the month's currency (0 / null when there is none). */
function historySpent(month, category) {
  const spent = historyState.answer.byMonth[month].spent[category];
  if (!spent) return 0;
  return (historyCurrencyOf(month) === 'INR' ? spent.inr : spent.sgd) || 0;
}
function historyBudget(month, category) {
  const budget = historyState.answer.byMonth[month].budget[category];
  if (!budget) return null;
  const amount = historyCurrencyOf(month) === 'INR' ? budget.inr : budget.sgd;
  return amount ? amount : null;
}

/** The colour of a cell (owner, 25-Dec-2026): 'over' red, 'under' green, 'none' grey. */
function historyColour(spent, budget) {
  if (budget === null) return spent > 0 ? 'over' : (spent < 0 ? 'under' : 'none');
  return spent > budget ? 'over' : 'under';
}

/**
 * The categories with a budget or spending in at least one shown month, in the order of the rows (owner, 26-Dec-2026):
 * first those with spending in EVERY shown month, then those with spending in some, last those with none (only a
 * budget); Track order inside each group. "Spending" = the number shown is not 0 (a refund counts).
 */
function historyVisibleCategories() {
  const visible = historyState.answer.categories.filter(function (category) {
    return historyState.months.some(function (month) {
      return historySpent(month, category.name) !== 0 || historyBudget(month, category.name) !== null;
    });
  });
  const group = function (category) {
    const monthsSpent = historyState.months.filter(function (month) { return roundUpWhole(historySpent(month, category.name)) !== 0; }).length;
    if (monthsSpent === historyState.months.length) return 0;
    return monthsSpent > 0 ? 1 : 2;
  };
  return visible
    .map(function (category, index) { return { category: category, group: group(category), index: index }; })
    .sort(function (a, b) { return (a.group - b.group) || (a.index - b.index); })
    .map(function (entry) { return entry.category; });
}

// ----- Drawing -----

function drawHistory() {
  const answer = historyState.answer;
  if (!answer) return;
  const grid = $('historyGrid');
  grid.innerHTML = '';
  grid.style.gridTemplateColumns = 'minmax(92px, 1.2fr) repeat(' + historyState.months.length + ', minmax(84px, 1fr))';
  grid.appendChild(make('div', 'historyCorner', ''));
  historyState.months.forEach(function (month) { grid.appendChild(historyMonthHeader(month)); });

  const categories = historyVisibleCategories();
  // Total first, right under the month names (owner, 26-Dec-2026): the shown categories added up exactly, then
  // rounded up once.
  grid.appendChild(make('div', 'historyName historyTotal', 'Total'));
  historyState.months.forEach(function (month) {
    let spent = 0;
    let budget = 0;
    categories.forEach(function (category) {
      spent += historySpent(month, category.name);
      budget += historyBudget(month, category.name) || 0;
    });
    const cell = historyCell(month, spent, budget ? budget : null);
    cell.classList.add('historyTotal');
    const names = categories.map(function (category) { return category.name; });
    cell.addEventListener('click', function () { if (names.length) openHistoryItems(month, names, 'Total'); });
    grid.appendChild(cell);
  });

  categories.forEach(function (category) {
    grid.appendChild(make('div', 'historyName', category.label));
    historyState.months.forEach(function (month) {
      const cell = historyCell(month, historySpent(month, category.name), historyBudget(month, category.name));
      cell.addEventListener('click', function () { openHistoryItems(month, [category.name], category.label); });
      grid.appendChild(cell);
    });
  });

  $('historyEarlier').disabled = answer.months.indexOf(earliestShownMonth()) <= 0;
}

/** A month's column heading: its name (tap = pick another month), × for an added month, and the S$ | ₹ switch. */
function historyMonthHeader(month) {
  const header = make('div', 'historyMonth', '');
  const top = make('div', 'historyMonthTop', '');
  top.appendChild(makeButton(month.replace('-', ' '), 'historyMonthName', function () { openMonthPicker(month); }));
  if (historyState.added[month]) top.appendChild(makeButton('×', 'historyRemove', function () { removeHistoryMonth(month); }));
  header.appendChild(top);

  const switcher = make('div', 'historySwitch', '');
  const current = historyCurrencyOf(month);
  [['SGD', 'S$'], ['INR', '₹']].forEach(function (pair) {
    const button = makeButton(pair[1], pair[0] === current ? 'chosen' : '', function () {
      historyState.currency[month] = pair[0];
      drawHistory();
    });
    if (pair[0] === 'INR' && !historyState.answer.byMonth[month].inrPerSgd) button.disabled = true;
    switcher.appendChild(button);
  });
  header.appendChild(switcher);
  return header;
}

/** One cell: the amount spent, the budget small underneath, coloured. */
function historyCell(month, spent, budget) {
  const cell = make('div', 'historyCell ' + historyColour(spent, budget), '');
  const currency = historyCurrencyOf(month);
  cell.appendChild(make('div', 'historySpent', wholeNumberText(spent, currency)));
  cell.appendChild(make('div', 'historyBudget', budget === null ? '' : wholeNumberText(budget, currency)));
  return cell;
}

/** [+ Earlier]: adds the month before the earliest one shown, as the last column. */
function addEarlierHistoryMonth() {
  const months = historyState.answer.months;
  const at = months.indexOf(earliestShownMonth());
  if (at <= 0) return;
  const month = months[at - 1];
  historyState.months.push(month);
  historyState.added[month] = true;
  drawHistory();
}

function removeHistoryMonth(month) {
  historyState.months = historyState.months.filter(function (shown) { return shown !== month; });
  delete historyState.added[month];
  drawHistory();
}

// ----- Picking a month (tap on a month name) -----

/** The list of every month, newest first, grouped by budget year ("Nov 2026 - Oct 2027"); shown months greyed. */
function openMonthPicker(month) {
  historyState.picking = month;
  const list = $('monthList');
  list.innerHTML = '';
  const answer = historyState.answer;
  let year = null;
  answer.months.slice().reverse().forEach(function (label) {
    const budgetYear = answer.byMonth[label].budgetYear;
    if (budgetYear !== year) {
      year = budgetYear;
      list.appendChild(make('div', 'monthYear', 'Nov ' + (Number(budgetYear) - 1) + ' – Oct ' + budgetYear));
    }
    const button = makeButton(label.replace('-', ' '), 'secondary small monthChoice', function () { pickHistoryMonth(label); });
    if (historyState.months.indexOf(label) !== -1) button.disabled = true;
    list.appendChild(button);
  });
  $('monthPopup').classList.remove('hidden');
}

function closeMonthPicker() {
  historyState.picking = null;
  $('monthPopup').classList.add('hidden');
}

/** The picked month takes the tapped month's place; the columns stay newest first. */
function pickHistoryMonth(label) {
  const old = historyState.picking;
  closeMonthPicker();
  if (!old || historyState.months.indexOf(label) !== -1) return;
  historyState.months = historyState.months.map(function (month) { return month === old ? label : month; });
  if (historyState.added[old]) { delete historyState.added[old]; historyState.added[label] = true; }
  const order = historyState.answer.months;
  historyState.months.sort(function (a, b) { return order.indexOf(b) - order.indexOf(a); });
  drawHistory();
}

// ----- The list behind one amount (MVP1.2 Step 5, owner 26-Dec-2026) -----
// Tap a cell: a pop-up lists what makes up that amount - this year the entries (date, note, who added it), earlier
// months and EMI the pieces of the month total. Tap a Total: the same for every category shown, under a heading
// per category. S$ and ₹ side by side, a third currency's original small underneath; 20 items a page. A list seen
// before shows at once and is quietly refreshed (kept only while the app is open).

const HISTORY_ITEMS_PER_PAGE = 20;
const historyItemsState = {
  kept: {},     // { 'Nov-2026|EatOut': [list, ...] } lists already loaded (a list = one getHistoryItems answer)
  key: null,    // the pop-up's list, or null when it is closed
  title: '',
  page: 0,
};

/** Opens the pop-up for these categories in one month (one category = a cell, several = the Total row). */
function openHistoryItems(month, categories, title) {
  const key = month + '|' + categories.join(',');
  historyItemsState.key = key;
  historyItemsState.title = title + ' · ' + month.replace('-', ' ');
  historyItemsState.page = 0;
  $('itemsPopup').classList.remove('hidden');
  drawHistoryItems();

  const keep = function (lists) {
    historyItemsState.kept[key] = lists;
    if (historyItemsState.key === key) drawHistoryItems();
  };
  const failed = function () {
    if (historyItemsState.key === key && !historyItemsState.kept[key]) $('itemsLoading').textContent = 'Could not load - please try again.';
  };
  if (categories.length === 1) {
    callServer('getHistoryItems', [categories[0], month], function (list) { keep([list]); }, failed);
  } else {
    callServer('getHistoryMonthItems', [categories, month], function (answer) { keep(answer.lists); }, failed);
  }
}

function closeHistoryItems() {
  historyItemsState.key = null;
  $('itemsPopup').classList.add('hidden');
}

function moveHistoryItemsPage(step) {
  historyItemsState.page += step;
  drawHistoryItems();
}

/** Draws the pop-up from the kept lists ("Loading…" when there are none yet). */
function drawHistoryItems() {
  const lists = historyItemsState.kept[historyItemsState.key];
  $('itemsTitle').textContent = historyItemsState.title;
  $('itemsLoading').textContent = 'Loading…';
  $('itemsLoading').classList.toggle('hidden', !!lists);
  ['itemsTotal', 'itemsNote', 'itemsList', 'itemsPager'].forEach(function (id) { $(id).innerHTML = ''; });
  if (!lists) return;

  const rows = historyItemRows(lists);
  const pages = Math.max(1, Math.ceil(rows.filter(function (row) { return row.item; }).length / HISTORY_ITEMS_PER_PAGE));
  historyItemsState.page = Math.min(Math.max(historyItemsState.page, 0), pages - 1);

  drawHistoryItemsTotal(lists);
  const note = lists[0].monthNote;
  $('itemsNote').textContent = note || '';
  $('itemsNote').classList.toggle('hidden', !note);

  const list = $('itemsList');
  if (!rows.length) { list.appendChild(make('div', 'itemsEmpty', 'Nothing spent')); return; }
  const heading = make('div', 'itemRow itemsColumns', '');
  heading.appendChild(make('div', 'itemText', ''));
  heading.appendChild(make('div', 'itemAmount', 'S$'));
  heading.appendChild(make('div', 'itemAmount', '₹'));
  list.appendChild(heading);
  historyItemsPage(rows, historyItemsState.page).forEach(function (row) {
    list.appendChild(row.item ? historyItemRow(row.item) : historyItemsHeading(row.list));
  });
  if (pages > 1) drawHistoryItemsPager(rows, pages);
}

/** The total at the top: S$ · ₹ · number of items (₹ left out when there is no rate). Exact sum, rounded up once. */
function drawHistoryItemsTotal(lists) {
  let sgd = 0;
  let inr = 0;
  let count = 0;
  lists.forEach(function (list) {
    sgd += list.total.sgd;
    inr = inr === null || list.total.inr === null ? null : inr + list.total.inr;
    count += list.total.count;
  });
  const parts = ['S$ ' + wholeNumberText(sgd, 'SGD')];
  if (inr !== null) parts.push('₹ ' + wholeNumberText(inr, 'INR'));
  parts.push(count + (count === 1 ? ' item' : ' items'));
  $('itemsTotal').textContent = parts.join(' · ');
}

/**
 * The lists as rows in order: with several categories, a heading row before each category that has items
 * ({ list }), then its items ({ item, list }). One category: just its items.
 */
function historyItemRows(lists) {
  const rows = [];
  lists.forEach(function (list) {
    if (!list.items.length) return;
    if (lists.length > 1) rows.push({ list: list });
    list.items.forEach(function (item) { rows.push({ item: item, list: list }); });
  });
  return rows;
}

/** The rows of one page: 20 items, with their category's heading again when a page starts in the middle of one. */
function historyItemsPage(rows, page) {
  const items = rows.filter(function (row) { return row.item; });
  const shown = items.slice(page * HISTORY_ITEMS_PER_PAGE, (page + 1) * HISTORY_ITEMS_PER_PAGE);
  const result = [];
  shown.forEach(function (row, index) {
    const startsCategory = index === 0 || shown[index - 1].list !== row.list;
    if (startsCategory && rows.some(function (other) { return !other.item && other.list === row.list; })) result.push({ list: row.list });
    result.push(row);
  });
  return result;
}

/** A category's heading in the Total list: its name and its total. */
function historyItemsHeading(list) {
  const row = make('div', 'itemRow itemsHeading', '');
  row.appendChild(make('div', 'itemText', historyCategoryLabel(list.category)));
  row.appendChild(make('div', 'itemAmount', wholeNumberText(list.total.sgd, 'SGD')));
  row.appendChild(make('div', 'itemAmount', list.total.inr === null ? '' : wholeNumberText(list.total.inr, 'INR')));
  return row;
}

/**
 * One item. An entry: its note, then "1 Dec · who added it" small; a piece: where it came from (e.g. "Groc Reg"),
 * if known. S$ and ₹ on the right; a third currency's original small under the S$ amount.
 */
function historyItemRow(item) {
  const row = make('div', 'itemRow', '');
  const text = make('div', 'itemText', '');
  if (item.date !== undefined) {
    text.appendChild(make('div', 'itemNote', item.note || ''));
    text.appendChild(make('div', 'itemWho', historyDayText(item.date) + (item.addedBy ? ' · ' + item.addedBy : '')));
  } else {
    text.appendChild(make('div', 'itemNote', item.from || ''));
  }
  row.appendChild(text);
  const sgd = make('div', 'itemAmount', wholeNumberText(item.sgd, 'SGD'));
  if (item.original) sgd.appendChild(make('div', 'itemOriginal', wholeNumberText(item.original.amount, item.original.currency) + ' ' + item.original.currency));
  row.appendChild(sgd);
  row.appendChild(make('div', 'itemAmount', item.inr === null ? '' : wholeNumberText(item.inr, 'INR')));
  return row;
}

/** ‹ Back · 21–40 of 45 · Next › */
function drawHistoryItemsPager(rows, pages) {
  const count = rows.filter(function (row) { return row.item; }).length;
  const page = historyItemsState.page;
  const pager = $('itemsPager');
  const back = makeButton('‹ Back', 'secondary small', function () { moveHistoryItemsPage(-1); });
  back.disabled = page === 0;
  const next = makeButton('Next ›', 'secondary small', function () { moveHistoryItemsPage(1); });
  next.disabled = page === pages - 1;
  pager.appendChild(back);
  pager.appendChild(make('span', 'tip', (page * HISTORY_ITEMS_PER_PAGE + 1) + '–' + Math.min(count, (page + 1) * HISTORY_ITEMS_PER_PAGE) + ' of ' + count));
  pager.appendChild(next);
}

/** '2026-12-01' -> '1 Dec'. */
function historyDayText(date) {
  const parts = String(date).split('-');
  if (parts.length !== 3) return String(date);
  return Number(parts[2]) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(parts[1]) - 1];
}

/** A category's short label from the History answer ('EatOut' -> 'Eat out'). */
function historyCategoryLabel(name) {
  const found = historyState.answer.categories.filter(function (category) { return category.name === name; })[0];
  return found ? found.label : name;
}

// ---------------------------------------------------------------------------
// ⚙ Settings tab - Step 8.2. Each setting is its own section in index.html; add new ones the same way.
// ---------------------------------------------------------------------------

function loadSettings() {
  $('currentCurrency').textContent = '…';
  callServer('getSettings', [], drawSettings);
}

function drawSettings(answer) {
  $('settingsWho').textContent = answer.userName;
  $('sheetLink').href = answer.sheetUrl; // from the server after sign-in - the sheet's address is not on GitHub
  $('sheetLink').classList.remove('hidden');
  $('currentCurrency').textContent = answer.currentCurrency;

  // Currency choices, the current one first selected; the date can be today or later only (owner).
  const select = $('newCurrency');
  select.innerHTML = '';
  answer.currencies.forEach(function (code) {
    const option = make('option', '', code);
    option.value = code;
    if (code === answer.currentCurrency) option.selected = true;
    select.appendChild(option);
  });
  $('currencyFrom').min = answer.today;
  $('currencyFrom').value = answer.today;
  resetCurrencyConfirm();

  // History, newest first. A change that starts today or later can be deleted (two taps).
  const list = $('currencyHistory');
  list.innerHTML = '';
  answer.history.forEach(function (row) {
    const line = make('div', 'entryDetail', 'From ' + row.fromText + ': ' + row.currency + (row.changedBy ? ' · ' + row.changedBy : ''));
    if (row.canDelete) {
      const remove = makeButton('Delete', 'link', function () {
        if (!remove.classList.contains('confirming')) { remove.classList.add('confirming'); remove.textContent = 'Confirm delete'; return; }
        remove.disabled = true;
        callServer('deleteCurrencyChange', [row.from], function (refreshed) {
          useCurrencyHistory(refreshed.history);
          drawSettings(refreshed);
          showBanner('Deleted the change to ' + row.currency + ' from ' + row.fromText + '.', 'good');
        });
      });
      line.appendChild(remove);
    }
    list.appendChild(line);
  });

  $('lastSaveSpeed').textContent = answer.lastSaveTimings || 'No save yet.';
  $('geminiUsage').textContent = answer.geminiReady
    ? answer.geminiUsedToday + ' of ' + answer.geminiDailyLimit + ' used today'
    : 'Not set up (no Gemini key) - keywords only.';
}

/** After a currency change in Settings, the phone reader uses the new history at once (Step 8.5). */
function useCurrencyHistory(history) {
  if (!state.readerData) return;
  state.readerData.currencyHistory = history.map(function (row) {
    return { from: new Date(row.from + 'T00:00').toISOString(), currency: row.currency };
  });
}

/** Back to "Change" when the currency or date is changed after the first tap. */
function resetCurrencyConfirm() {
  $('saveCurrency').textContent = 'Change';
  $('saveCurrency').classList.remove('confirming');
  $('currencyWarning').classList.add('hidden');
}

/**
 * First tap: shows what the change will do (owner: "Are you sure?" with the side effects).
 * Second tap ("Confirm change"): saves it.
 */
function changeCurrency() {
  const currency = $('newCurrency').value;
  const from = $('currencyFrom').value;
  const button = $('saveCurrency');
  if (!from) { showBanner('Please pick the date the change starts.', 'bad'); return; }

  if (!button.classList.contains('confirming')) {
    const fromText = new Date(from + 'T00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    let warning = 'From ' + fromText + ', amounts with no currency will be ' + currency + '. ' +
      'Expenses in any other currency' + (currency === 'SGD' ? '' : ' (including SGD)') + ' will go to Trip. ' +
      '"Dollars" still means SGD. The Track tab stays in SGD. Saved expenses do not change.';
    if (currency === 'INR') warning += ' India expenses will no longer go to Travel ind (they are then local).';
    $('currencyWarning').textContent = warning;
    $('currencyWarning').classList.remove('hidden');
    button.classList.add('confirming');
    button.textContent = 'Confirm change';
    return;
  }

  button.disabled = true;
  callServer('changeDefaultCurrency', [currency, from], function (refreshed) {
    button.disabled = false;
    useCurrencyHistory(refreshed.history);
    drawSettings(refreshed);
    showBanner('Default currency set to ' + currency + ' from ' + from + '. The other user will be told when they next open the app.', 'good');
  }, function () { button.disabled = false; resetCurrencyConfirm(); });
}

function syncHandEditsNow() {
  const button = $('syncNow');
  button.disabled = true;
  button.textContent = 'Syncing…';
  const done = function () { button.disabled = false; button.textContent = 'Sync hand edits now'; };
  callServer('syncHandEditsNow', [], function (message) { done(); showBanner(message, 'good'); }, done);
}

// ---------------------------------------------------------------------------
// Test-entry clean-up (Step 8.3, inside Settings): list every entry, tick the test ones, undo them in one go.
// ---------------------------------------------------------------------------

const cleanup = { entries: [], ticked: {} }; // ticked: { 'E-…': true }

function loadCleanup() {
  $('cleanupArea').classList.remove('hidden');
  $('cleanupList').textContent = 'Loading…';
  cleanup.ticked = {};
  callServer('listEntriesForCleanup', [], function (entries) { cleanup.entries = entries; drawCleanup(); },
    function (problem) { $('cleanupList').textContent = 'Could not load the entries: ' + problem.message; });
}

function drawCleanup() {
  const list = $('cleanupList');
  list.innerHTML = '';
  if (!cleanup.entries.length) list.appendChild(make('p', 'tip', 'No entries - nothing to clean up.'));

  cleanup.entries.forEach(function (entry) {
    // A <label> makes the whole row tick the box when tapped.
    const row = make('label', 'cleanupRow' + (cleanup.ticked[entry.id] ? ' ticked' : ''));
    const box = make('input');
    box.type = 'checkbox';
    box.checked = Boolean(cleanup.ticked[entry.id]);
    box.addEventListener('change', function () {
      if (box.checked) cleanup.ticked[entry.id] = true; else delete cleanup.ticked[entry.id];
      drawCleanup();
    });
    const text = make('div');
    text.appendChild(make('div', 'entryMain', money(entry.sgdAmount) + ' · ' + labelOf(entry.category) + ' · ' + entry.expenseDate));
    text.appendChild(make('div', 'entryDetail', entry.text));
    text.appendChild(make('div', 'entryDetail', 'by ' + entry.loggedBy + ' · ' + entry.source + ' · added ' + entry.loggedAt + ' · ' + entry.id));
    row.appendChild(box);
    row.appendChild(text);
    list.appendChild(row);
  });

  const count = Object.keys(cleanup.ticked).length;
  const button = $('undoTicked');
  button.disabled = count === 0;
  button.classList.remove('confirming');
  button.textContent = 'Undo ticked (' + count + ')';
}

/** First tap asks to confirm; second tap undoes all ticked entries on the server. */
function undoTicked() {
  const ids = Object.keys(cleanup.ticked);
  const button = $('undoTicked');
  if (!button.classList.contains('confirming')) {
    button.classList.add('confirming');
    button.textContent = 'Confirm undo of ' + ids.length;
    return;
  }
  button.disabled = true;
  button.textContent = 'Undoing ' + ids.length + '…';
  callServer('undoEntriesForCleanup', [ids], function (result) {
    const problems = result.problems.map(function (p) { return p.id + ': ' + p.error; }).join(' ');
    showBanner('Undone ' + result.undone.length + ' of ' + ids.length + ' entries.' + (problems ? ' Not undone - ' + problems : ''),
      problems ? 'bad' : 'good');
    window.scrollTo(0, 0); // the result is in the banner at the top
    loadCleanup();
  }, function () { drawCleanup(); window.scrollTo(0, 0); });
}

// ---------------------------------------------------------------------------
// Start the page. This MUST stay the last thing in the file: start-up uses settings (const …) defined
// above, and JavaScript cannot use a const before the line that defines it has run. (A setting added
// below the old start-up line broke the page on 21-Dec-2026: "cannot access BANNER_IDS before initialization".)
// ---------------------------------------------------------------------------
/**
 * The page's name, and on the next-build test page a "NEXT BUILD" label, so it is never mistaken for live (owner,
 * 22-Dec-2026). Both come from config.js; live shows no label. The Home Screen name is read from the page title.
 */
function showBuildName() {
  if (CONFIG.pageName) {
    document.title = CONFIG.pageName;
    const homeScreenName = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (homeScreenName) homeScreenName.setAttribute('content', CONFIG.pageName);
  }
  if (!CONFIG.buildLabel) return;
  ['buildLabel', 'buildLabelSignIn'].forEach(function (id) {
    $(id).textContent = CONFIG.buildLabel;
    $(id).classList.remove('hidden');
  });
}

function startPage() {
  showBuildName();
  $('sayForm').addEventListener('submit', function (event) { event.preventDefault(); checkSentence(); });
  $('signOut').addEventListener('click', function (event) { event.preventDefault(); signOut(); });
  $('sentence').addEventListener('input', startAutoCheck);
  $('confirmAll').addEventListener('click', confirmAll);
  $('tabAdd').addEventListener('click', function () { showTab('add'); });
  $('tabEntries').addEventListener('click', function () { showTab('entries'); });
  $('tabHistory').addEventListener('click', function () { showTab('history'); });
  $('tabSettings').addEventListener('click', function () { showTab('settings'); });
  $('historyEarlier').addEventListener('click', addEarlierHistoryMonth);
  $('monthCancel').addEventListener('click', closeMonthPicker);
  $('itemsClose').addEventListener('click', closeHistoryItems);
  $('dayBack').addEventListener('click', function () { loadDay(shiftDay(entriesState.day, -1)); });
  $('dayNext').addEventListener('click', function () { loadDay(shiftDay(entriesState.day, 1)); });
  $('dayToday').addEventListener('click', function () { loadDay(todayInput()); });
  $('dayInput').addEventListener('change', function () { loadDay($('dayInput').value); });
  $('saveCurrency').addEventListener('click', changeCurrency);
  $('newCurrency').addEventListener('change', resetCurrencyConfirm);
  $('currencyFrom').addEventListener('change', resetCurrencyConfirm);
  $('syncNow').addEventListener('click', syncHandEditsNow);
  $('showCleanup').addEventListener('click', loadCleanup);
  $('tickNone').addEventListener('click', function () { cleanup.ticked = {}; drawCleanup(); });
  $('undoTicked').addEventListener('click', undoTicked);
  setUpMic();
  setUpNotePopup();
  // iPhone Safari shows a button's pressed look (:active in app.css) only when the page listens for touches.
  document.addEventListener('touchstart', function () {}, { passive: true });
  $('check').disabled = true;
  if (readSession()) startApp(); else showSignIn();
  checkForNewerPage();
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkForNewerPage(); });
}
startPage();
