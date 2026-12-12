const assert = require('node:assert/strict');
const {test, after} = require('node:test');
const {JSDOM} = require('jsdom');

const dom = new JSDOM('<div id="root"></div>', {
  url: 'http://localhost/index.html#/',
  pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
global.location = dom.window.location;
Object.defineProperty(global, 'navigator', {value: dom.window.navigator, configurable: true});
global.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
global.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
global.chrome = {i18n: {getUILanguage: () => 'en', getMessage: key => key}};

process.env.BABEL_DISABLE_CACHE = '1';
require('@babel/register')({
  cache: false,
  extensions: ['.js', '.jsx'],
  presets: ['@babel/preset-react', ['@babel/preset-env', {targets: {node: 'current'}}]],
  plugins: [
    ['@babel/plugin-proposal-decorators', {legacy: true}],
    '@babel/plugin-syntax-dynamic-import',
    '@babel/plugin-proposal-class-properties',
  ],
});
require.extensions['.svg'] = () => {};
const originalChannel = global.MessageChannel;
global.MessageChannel = dom.window.MessageChannel;
const React = require('react');
const ReactDOM = require('react-dom');
const {Simulate} = require('react-dom/test-utils');
const {Provider} = require('mobx-react');
global.MessageChannel = originalChannel;
const {types} = require('mobx-state-tree');
const {when} = require('mobx');
const container = document.getElementById('root');
after(() => dom.window.close());

// Keep the real search, result pages and tracker component. Stub tracker I/O.
const Tracker = types.model({id: types.identifier}).volatile(() => ({
  worker: {}, meta: {name: 'test'}, attach() {}, deattach() {}, setProfileOptions() {}, getIconUrl() {},
}));
const rootModule = {__esModule: true};
require.cache[require.resolve('../src/stores/RootStore')] = {exports: rootModule};
require.cache[require.resolve('../src/stores/TrackerStore')] = {exports: {__esModule: true, default: Tracker}};
const Search = require('../src/stores/SearchStore').default;
const ProfileTracker = require('../src/components/ProfileTracker.jsx').default;
const Root = rootModule.default = types.model({
  trackers: types.array(Tracker), searches: types.array(Search),
}).volatile(() => ({
  profiles: {prepSelectedTrackerIds: ['a', 'b'], isSelectedTracker: () => true},
  filters: {getFilter: () => () => true},
  options: {options: {sorts: [{by: 'size'}]}},
})).actions(self => ({
  replace() { self.searches.replace([{id: 2, query: 'new'}]); },
}));

const blocked = () => Promise.reject({code: 'CHALLENGE_REQUIRED', url: 'https://tracker.test/'});
const success = (...urls) => ({success: true, results: urls.map(url => ({title: 'Ubuntu', url, size: 12}))});
const focus = () => window.dispatchEvent(new window.Event('focus'));
const shield = () => container.querySelector('.tracker__challenge');

function setHidden(hidden) {
  Object.defineProperty(document, 'hidden', {configurable: true, value: hidden});
  document.dispatchEvent(new window.Event('visibilitychange'));
}

function switchTabs() {
  setHidden(true);
  setHidden(false);
}

async function setup(t, a, b = {search: async () => success('other')}) {
  const root = Root.create({trackers: [{id: 'a'}, {id: 'b'}], searches: [{id: 1, query: 'Ubuntu'}]});
  Object.assign(root.trackers[0].worker, a);
  Object.assign(root.trackers[1].worker, b);
  const search = root.searches[0];
  await search.search();
  ReactDOM.render(React.createElement(Provider, {rootStore: root},
    React.createElement(ProfileTracker, {profileTrackerStore: {tracker: root.trackers[0]}})), container);
  t.after(() => ReactDOM.unmountComponentAtNode(container));
  return {root, search, tracker: search.trackerSearch.get('a')};
}

test('return retries only the clicked tracker once, preserving and deduplicating results', async t => {
  let calls = 0, others = 0;
  const {search, tracker} = await setup(t, {search: async () => ++calls === 1 ? blocked() : success('other', 'new')},
    {search: async () => { others++; return success('other'); }});
  focus();
  assert.equal(calls, 1);
  Simulate.click(shield());
  document.dispatchEvent(new window.Event('visibilitychange'));
  focus();
  assert.equal(calls, 1);
  setHidden(true);
  assert.equal(calls, 1);
  setHidden(false);
  focus();
  await when(() => tracker.state === 'done', {timeout: 1000});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shield(), null);
  assert.deepEqual(search.pages[0].results.map(r => r.url), ['other', 'new']);
  assert.equal(search.pages.length, 1);
  assert.deepEqual([calls, others], [2, 1]);
});

test('second challenge stays actionable, auth replaces shield and no retries loop', async t => {
  let calls = 0, others = 0;
  const {tracker, search} = await setup(t, {search: async () => ++calls < 3 ? blocked() : {success: false, error: 'AUTH', url: 'https://tracker.test/'}}, {search: () => { others++; return blocked(); }});
  Simulate.click(shield());
  switchTabs();
  await when(() => tracker.state === 'error', {timeout: 1000});
  switchTabs();
  assert.equal(calls, 2);
  assert.ok(search.trackerSearch.get('b').challengeRequired);
  Simulate.click(shield());
  switchTabs();
  await when(() => !!tracker.authRequired, {timeout: 1000});
  assert.equal(shield(), null);
  assert.ok(container.querySelector('.tracker__login'));
  assert.equal(others, 1);
});

test('a different search cancels a pending return', async t => {
  let calls = 0;
  const {root} = await setup(t, {search: () => { calls++; return blocked(); }});
  Simulate.click(shield());
  root.replace();
  switchTabs();
  assert.equal(calls, 1);
});

test('pagination retries the original cursor on its own page', async t => {
  const cursors = [];
  const otherCursors = [];
  const {search} = await setup(t, {
    search: async () => ({...success('first'), nextPageRequest: 'cursor'}),
    searchNext: async cursor => { cursors.push(cursor); return cursors.length === 1 ? blocked() : success('second'); },
  }, {
    search: async () => ({...success('other'), nextPageRequest: 'b2'}),
    searchNext: async cursor => {
      otherCursors.push(cursor);
      return {...success(cursor), nextPageRequest: cursor === 'b2' ? 'b3' : undefined};
    },
  });
  await search.searchNext();
  assert.equal(search.hasNextQuery, true);
  await search.searchNext();
  Simulate.click(shield());
  switchTabs();
  await when(() => search.pages[1].results.length === 2, {timeout: 1000});
  assert.deepEqual(otherCursors, ['b2', 'b3']);
  assert.deepEqual(cursors, ['cursor', 'cursor']);
  assert.deepEqual(search.pages[1].results.map(r => r.url), ['b2', 'second']);
  assert.deepEqual(search.pages[2].results.map(r => r.url), ['b3']);
});

test('modified clicks, unmount and page-less quick search cannot start a retry', async t => {
  let calls = 0;
  const {tracker} = await setup(t, {search: () => { calls++; return blocked(); }});
  Simulate.click(shield(), {ctrlKey: true});
  switchTabs();
  assert.equal(calls, 1);
  Simulate.click(shield());
  ReactDOM.unmountComponentAtNode(container);
  switchTabs();
  assert.equal(calls, 1);
  await tracker.search();
  await tracker.retryChallenge();
  assert.equal(calls, 2);
});
