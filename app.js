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
 *   { key, expense, mode, replaces, status, editing, summary, savedId, number, of, saveError, sentAt, took, timings }
 *     expense  - the expense from the server (amount, currency, category, date, ...)
 *     mode     - 'new' (from what was said) or 'edit' (an entry from the Entries tab being changed)
 *     replaces - for 'edit': the ID of the entry being changed
 *     status   - 'open' | 'busy' (amount/date being recalculated) | 'sending' (Confirm tapped: shown as "Done",
 *                the server is still finishing - Step 8.5) | 'saved' (the server answered: really saved)
 *     saveError - why the last save failed (shown in red; the card is open again to retry)
 *     took, timings - seconds from Confirm to "saved", and the server's step times (for testing - owner)
 *     editing  - null | 'amount' | 'date'  (which small editor is open)
 *     number, of - "Expense 2 of 3" within one sentence
 * Every change calls draw(), which redraws the progress bar and all cards from this list.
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
};

const $ = function (id) { return document.getElementById(id); };

// ---------------------------------------------------------------------------
// Start-up: signed in already (session on this phone)? Then start; otherwise show "Sign in with Google".
// ---------------------------------------------------------------------------
const SESSION_STORAGE_KEY = 'expenseTrackerSession';
// Actions that only READ or work something out (nothing is saved), so they can safely be sent again
// when the connection drops - e.g. right after Siri hands over to Safari. Saves are never re-sent
// automatically, so an expense can never be logged twice.
const SAFE_TO_RETRY = ['getStartupData', 'previewForPage', 'updateCardForPage', 'entryAsCard', 'listEntriesForDay',
  'getPhoneReader', 'rateForPage', 'suggestCategoryForPage',
  'getSettings', 'listEntriesForCleanup'];
const RETRY_WAIT_SECONDS = [1, 3]; // wait 1 s, then 3 s, before giving up
// A request with no answer by then counts as failed. Changes get longer: undoing many entries at once takes time.
const READ_TIMEOUT_SECONDS = 30;
const SAVE_TIMEOUT_SECONDS = 120;
// Actions that change something: sent with keepalive so they finish even if the app is closed straight away.
const SAVING_ACTIONS = ['saveFromPage', 'saveManyFromPage', 'saveEditFromPage', 'removeEntry', 'undoEntriesForCleanup',
  'changeDefaultCurrency', 'deleteCurrencyChange', 'syncHandEditsNow', 'signOut'];
const SPEECH_LANGUAGE = 'en-IN'; // English (India) speech model - better for Indian accents (owner, 21-Dec-2026)
const sentenceFromLink = new URLSearchParams(window.location.search).get('say') || '';
if (sentenceFromLink) history.replaceState(null, '', window.location.pathname); // so a reload does not log it twice

// (The buttons are wired up and the page started at the END of this file - see startPage.)

/** Loads the categories etc. and shows the app. */
function startApp() {
  $('starting').classList.add('hidden');
  $('signInScreen').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('who').textContent = readSession().userName;
  // Show what Siri heard straight away, so it is never lost even if the server is slow to answer.
  if (sentenceFromLink) $('sentence').value = sentenceFromLink;
  showBanner('Loading…', '');
  callServer('getStartupData', [], function (data) {
    state.categories = data.categories;
    state.firstDateInput = data.firstDateInput;
    state.lastDateInput = data.lastDateInput;
    state.readerData = data.reader;
    loadPhoneReader(); // from the phone's own copy when it is current - so even a Siri sentence is read at once
    $('check').disabled = false;
    // Hand edits found in the sheet (shown to both users - owner, 21-Dec-2026).
    // + a one-time notice, e.g. the other user changed the default currency (Step 8.2).
    const message = [takeUnfinishedSaves(), data.notice, data.syncMessage].filter(Boolean).join(' ');
    if (message) showBanner(message, ''); else hideBanner();
    if (sentenceFromLink) { $('sentence').value = sentenceFromLink; checkSentence(); }
  });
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

function signOut() {
  const session = readSession();
  localStorage.removeItem(SESSION_STORAGE_KEY);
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
// Voice (owner, 21-Dec-2026): the 🎤 uses the phone's own speech recognition, English (India) model.
// (A "Gemini listens" version was tried and dropped: Gemini is kept only as the category fallback, free tier.)
// The text goes into the box and is checked straight away.
//
// iPhone Safari's speech service sometimes fails on the second go without saying anything (owner test: the
// button showed "■ Stop" but nothing was heard, and Stop did not help). So, every time:
//   - the previous listener is shut down fully (abort) before a new one starts;
//   - the page resets the button itself - it never waits for the phone to say "ended";
//   - if listening has not started within MIC_START_SECONDS, or nothing is heard within MIC_LISTEN_SECONDS,
//     the page stops, says so, and the button is ready again;
//   - events from an older listener are ignored (each start gets its own number).
// ---------------------------------------------------------------------------

const MIC_START_SECONDS = 3;   // the phone must start listening within this time
const MIC_LISTEN_SECONDS = 10; // ... and hear some words within this time
const micState = { recognition: null, heard: '', session: 0, startTimer: null, listenTimer: null };

function setUpMic() {
  const PhoneRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!PhoneRecognition) return; // keep the keyboard tip (placeholder) only
  $('mic').classList.remove('hidden');
  $('sentence').placeholder = 'Tap 🎤 Speak (then pause) or type - e.g. dinner 45 and grab 12 yesterday';

  $('mic').addEventListener('click', function () {
    if (micState.recognition) { finishListening(true, ''); return; } // tap again = stop now and use what was heard
    stopAutoCheck();
    listenWithPhone(PhoneRecognition);
  });
}

function setMicButton(text, listening) {
  $('mic').textContent = text;
  $('mic').classList.toggle('listening', listening);
}

/** The phone's own speech recognition: a brand-new listener each time. */
function listenWithPhone(PhoneRecognition) {
  shutDownListener();
  const session = ++micState.session;
  const isCurrent = function () { return session === micState.session; }; // false for an old listener's events
  const recognition = new PhoneRecognition();
  recognition.lang = SPEECH_LANGUAGE;
  // Words are shown while you speak. iPhone Safari often never marks the words "final", so we keep the
  // latest words ourselves and use them when listening ends.
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.maxAlternatives = 1;

  const started = function () { if (isCurrent()) clearTimeout(micState.startTimer); };
  recognition.onstart = started;
  recognition.onaudiostart = started;
  recognition.onresult = function (event) {
    if (!isCurrent()) return;
    clearTimeout(micState.listenTimer);
    micState.heard = Array.from(event.results).map(function (result) { return result[0].transcript; }).join(' ').trim();
    $('sentence').value = micState.heard;
  };
  recognition.onerror = function (event) {
    if (!isCurrent()) return;
    finishListening(false, micProblemText(event.error));
  };
  recognition.onend = function () {
    if (isCurrent()) finishListening(true, '');
  };

  micState.recognition = recognition;
  micState.heard = '';
  setMicButton('■ Stop', true);
  micState.startTimer = setTimeout(function () {
    finishListening(false, 'The microphone did not start. Tap 🎤 again, or use the keyboard\'s 🎤.');
  }, MIC_START_SECONDS * 1000);
  micState.listenTimer = setTimeout(function () {
    finishListening(true, 'Did not hear anything. Tap 🎤 again, or use the keyboard\'s 🎤.');
  }, MIC_LISTEN_SECONDS * 1000);
  try {
    recognition.start();
  } catch (problem) {
    finishListening(false, 'Could not start the microphone (' + problem.message + '). Tap 🎤 again, or use the keyboard\'s 🎤.');
  }
}

/**
 * Ends listening and makes the button ready again, at once. useHeard: check the words heard so far.
 * problem: a message for the banner ('' = none; not shown when words were heard and are being checked).
 */
function finishListening(useHeard, problem) {
  const heard = micState.heard;
  shutDownListener();
  setMicButton('🎤 Speak', false);
  if (useHeard && heard) { $('sentence').value = heard; checkSentence(); return; }
  if (problem) showBanner(problem, 'bad');
}

/** Stops the current listener (if any) for good and forgets it; its later events are ignored. */
function shutDownListener() {
  clearTimeout(micState.startTimer);
  clearTimeout(micState.listenTimer);
  const old = micState.recognition;
  micState.recognition = null;
  micState.heard = '';
  micState.session++;
  if (old) { try { old.abort(); } catch (problem) { /* already stopped */ } }
}

/** A plain message for a speech error from the phone. */
function micProblemText(error) {
  if (error === 'not-allowed' || error === 'service-not-allowed') {
    return 'The microphone is not allowed for this page. On iPhone: Settings → Safari → Microphone → Allow, ' +
      'and Settings → Siri → "Siri & Dictation" must be on.';
  }
  if (error === 'no-speech') return 'Did not hear anything. Tap 🎤 and try again, a little closer to the phone.';
  if (error === 'audio-capture') {
    return 'The microphone is busy (Siri or another app may still be using it). Wait a moment and tap 🎤 again, ' +
      'or use the keyboard\'s 🎤.';
  }
  if (error === 'aborted') return '';
  return 'Voice problem: ' + error + '. Tap 🎤 again, or type.';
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
    return makeCard(expense, 'new', null, index + 1, expenses.length);
  });
  // Saved cards are cleared when a new sentence is checked; cards still waiting stay, below the new ones.
  const waiting = state.cards.filter(function (card) { return card.status !== 'saved'; });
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
const READER_STORAGE_KEY = 'expenseTrackerReader'; // { version, code }

/** Uses the phone's copy of the reader if it is the current version, otherwise downloads it once. */
function loadPhoneReader() {
  const wanted = state.readerData && state.readerData.version;
  if (!wanted) return;
  let kept = null;
  try { kept = JSON.parse(localStorage.getItem(READER_STORAGE_KEY) || 'null'); } catch (problem) { kept = null; }
  if (kept && kept.version === wanted && startReader(kept.code)) return;
  callServer('getPhoneReader', [], function (download) {
    if (!startReader(download.code)) return;
    try { localStorage.setItem(READER_STORAGE_KEY, JSON.stringify(download)); } catch (problem) { /* phone storage full: download again next time */ }
  });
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

/** For the cards just read on the phone: fetch missing exchange rates and ask Gemini where no keyword matched. */
function fillInFromServer() {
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
    if (expense.askingGemini && !expense.geminiAsked) {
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

function makeCard(expense, mode, replaces, number, of) {
  return { key: state.nextKey++, expense: expense, mode: mode, replaces: replaces,
    status: 'open', editing: null, summary: '', savedId: '', number: number, of: of };
}

function removeCard(key) { state.cards = state.cards.filter(function (card) { return card.key !== key; }); draw(); }

/** A card that can be saved: not saved yet, no error. */
function isWaiting(card) { return card.status !== 'saved' && !card.expense.error; }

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
  drawProgress();
  const holder = $('cards');
  holder.innerHTML = '';
  state.cards.forEach(function (card) { holder.appendChild(drawCard(card)); });
}

/**
 * The bar at the top: "1 of 3 confirmed · 2 to confirm" with Confirm all (owner, 21-Dec-2026).
 * Counts the cards from what was said (not errors, not an entry being edited).
 */
function drawProgress() {
  const counted = state.cards.filter(function (card) { return card.mode === 'new' && !card.expense.error; });
  // Confirmed = saved, or sent and still saving in the background (Step 8.5).
  const sending = counted.filter(function (card) { return card.status === 'sending'; }).length;
  const saved = counted.filter(function (card) { return card.status === 'saved'; }).length + sending;
  const waiting = counted.length - saved;

  const ready = readyToConfirm().length;
  const bar = $('progress');

  bar.classList.toggle('hidden', counted.length === 0);
  bar.classList.toggle('done', counted.length > 0 && waiting === 0);
  if (waiting === 0) {
    $('progressText').textContent = '✓ All ' + counted.length + ' confirmed';
  } else {
    const noCategory = waiting - ready;
    $('progressText').textContent = saved + ' of ' + counted.length + ' confirmed · ' + waiting + ' to confirm' +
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
    box.appendChild(make('div', 'success', '✓ Done · ' + money(expense.sgdForSheet) + ' · ' + labelOf(expense.category)));
    return box;
  }

  // Saved (the server confirmed it): one short line, the month total, and how long it took (for testing).
  if (card.status === 'saved') {
    box.classList.add('saved');
    box.appendChild(make('div', 'success', '✓ Saved ' + money(expense.sgdForSheet) + ' · ' + labelOf(expense.category) +
      ' · ' + expense.budgetMonth.label.split('-')[0] + '  (' + card.savedId + ')' + (card.took ? ' · took ' + card.took + ' s' : '')));
    box.appendChild(make('div', 'details', card.summary));
    if (card.timings) box.appendChild(make('div', 'details', 'Server steps: ' + card.timings));
    return box;
  }

  const title = card.mode === 'edit' ? 'Editing ' + card.replaces : (card.of > 1 ? 'Expense ' + card.number + ' of ' + card.of : 'Expense');
  const hasAmount = expense.amount !== null && expense.amount !== undefined;

  // Top line: what it is, and the buttons.
  const top = make('div', 'cardTop');
  const what = make('div');
  // Title + "✕ Remove": drop this card without saving it (owner, 21-Dec-2026).
  const titleLine = make('div', 'cardTitle', title + '  ');
  if (card.mode === 'new' && card.status === 'open') {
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
 * Top-right corner: Confirm + Retry (Save + Cancel when editing an entry), and under them
 * the "✎ Amount" and "✎ Date" buttons.
 */
function drawTopButtons(card) {
  const corner = make('div', 'corner');
  const buttons = make('div', 'topButtons');
  corner.appendChild(buttons);
  const expense = card.expense;
  const busy = card.status === 'busy';

  if (!expense.error) {
    const save = makeButton(busy ? 'Saving…' : (card.mode === 'edit' ? 'Save' : 'Confirm'), 'primary', function () { saveCard(card); });
    save.disabled = busy || !expense.category || expense.waitingForRate;
    buttons.appendChild(save);
  }
  if (card.mode === 'edit') {
    buttons.appendChild(makeButton('Cancel', 'secondary', function () { removeCard(card.key); }));
  } else {
    // Retry: drop this card and put what was said back in the box, to say or type it again.
    const retry = makeButton('Retry', 'secondary', function () {
      $('sentence').value = expense.note || expense.sentence || '';
      removeCard(card.key);
      $('sentence').focus();
    });
    retry.disabled = busy;
    buttons.appendChild(retry);
  }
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
  if (card.mode === 'edit') callServer('saveEditFromPage', [card.replaces, card.expense], function (saved) { markSaved(card, saved); }, function (problem) { markNotSaved(card, problem.message); });
  else callServer('saveFromPage', [card.expense], function (saved) { markSaved(card, saved); }, function (problem) { markNotSaved(card, problem.message); });
}

/** Confirm all (Step 8.5): every ready card in ONE request - the server does its checks once, not per card. */
function confirmAll() {
  const cards = readyToConfirm();
  if (!cards.length) return;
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
const SENDING_STORAGE_KEY = 'expenseTrackerSavesInProgress';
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

/** New cards that can be confirmed now (a category is picked). */
function readyToConfirm() {
  return state.cards.filter(function (card) {
    return card.mode === 'new' && isWaiting(card) && card.status === 'open' && card.expense.category && !card.expense.waitingForRate;
  });
}


// ---------------------------------------------------------------------------
// Tabs (Step 8.4): ➕ Add · 📋 Entries · ⚙ Settings, chosen from the bar at the bottom.
// ---------------------------------------------------------------------------

const TABS = { add: 'addView', entries: 'entriesView', settings: 'settingsView' };
const TAB_BUTTONS = { add: 'tabAdd', entries: 'tabEntries', settings: 'tabSettings' };

/** Shows one tab; Entries and Settings load fresh data each time they are opened. */
function showTab(name) {
  Object.keys(TABS).forEach(function (tab) {
    $(TABS[tab]).classList.toggle('hidden', tab !== name);
    $(TAB_BUTTONS[tab]).classList.toggle('chosen', tab === name);
  });
  hideBanner();
  window.scrollTo(0, 0);
  if (name === 'entries') loadDay(entriesState.day || todayInput());
  if (name === 'settings') loadSettings();
}

// ---------------------------------------------------------------------------
// 📋 Entries tab (Step 8.4, owner 21-Dec-2026): the entries ADDED on one day (not their expense date),
// both users', newest first. Each shows amount · category · added by · expense date, with Edit and
// Remove always visible; tapping the entry shows the rest (note, what was said, …). Any day can be chosen.
// ---------------------------------------------------------------------------

const entriesState = { day: '', open: {} }; // day: 'yyyy-MM-dd'; open: { id: true } for expanded entries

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
  if (day !== entriesState.day) entriesState.open = {};
  entriesState.day = day;
  $('dayInput').value = day;
  $('dayInput').max = todayInput();
  $('dayNext').disabled = day >= todayInput();
  $('dayToday').classList.toggle('hidden', day === todayInput());
  $('dayTotal').textContent = 'Loading…';
  callServer('listEntriesForDay', [day], drawDay, function () { $('dayTotal').textContent = ''; });
}

function drawDay(answer) {
  if (answer.day !== entriesState.day) return; // an older answer arriving after the user moved on
  const count = answer.entries.length;
  $('dayTotal').textContent = count ? count + ' entr' + (count === 1 ? 'y' : 'ies') + ' added · ' + money(answer.total) : 'Nothing added on this day.';
  const list = $('entriesList');
  list.innerHTML = '';
  answer.entries.forEach(function (entry) { list.appendChild(entryBox(entry)); });
}

/** One entry: summary + Edit / Remove on top; details below when tapped. */
function entryBox(entry) {
  const box = make('div', 'entry');
  const top = make('div', 'entryTop');

  const text = make('div', 'entryText');
  text.appendChild(make('div', 'entryMain', money(entry.sgdAmount) + ' · ' + labelOf(entry.category)));
  text.appendChild(make('div', 'entryDetail', 'by ' + entry.loggedBy + ' · expense ' + entry.expenseDate));
  text.addEventListener('click', function () {
    if (entriesState.open[entry.id]) delete entriesState.open[entry.id]; else entriesState.open[entry.id] = true;
    more.classList.toggle('hidden', !entriesState.open[entry.id]);
  });

  const side = make('div', 'entrySide');
  side.appendChild(makeButton('Edit', 'secondary small', function () { editEntry(entry.id); }));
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
  return box;
}

/** Opens an entry as a card on the Add tab, to change its category, amount or date (Save / Cancel). */
function editEntry(id) {
  callServer('entryAsCard', [id], function (expense) {
    showTab('add');
    const waiting = state.cards.filter(function (card) { return card.status !== 'saved'; });
    state.cards = [makeCard(expense, 'edit', id, 1, 1)].concat(waiting);
    draw();
    window.scrollTo(0, 0);
  });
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
function startPage() {
  $('sayForm').addEventListener('submit', function (event) { event.preventDefault(); checkSentence(); });
  $('signOut').addEventListener('click', function (event) { event.preventDefault(); signOut(); });
  $('sentence').addEventListener('input', startAutoCheck);
  $('confirmAll').addEventListener('click', confirmAll);
  $('tabAdd').addEventListener('click', function () { showTab('add'); });
  $('tabEntries').addEventListener('click', function () { showTab('entries'); });
  $('tabSettings').addEventListener('click', function () { showTab('settings'); });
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
  $('check').disabled = true;
  if (readSession()) startApp(); else showSignIn();
}
startPage();
