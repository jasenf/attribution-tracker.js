import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import AttributionTracker from '../src/attribution-tracker.js';

const originalGlobals = Object.fromEntries(
    ['window', 'document', 'navigator', 'sessionStorage'].map((name) => [
        name,
        Object.getOwnPropertyDescriptor(globalThis, name)
    ])
);

function createStorage() {
    const values = new Map();
    return {
        getItem(key) {
            return values.has(key) ? values.get(key) : null;
        },
        setItem(key, value) {
            values.set(key, String(value));
        },
        removeItem(key) {
            values.delete(key);
        }
    };
}

function installBrowser({ url = 'https://example.com/', referrer = '', cookies = {} } = {}) {
    const cookieJar = new Map(Object.entries(cookies));
    const location = new URL(url);

    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
        location,
        cookieConsent: undefined
        }
    });
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: {
            globalPrivacyControl: false,
            doNotTrack: '0'
        }
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        writable: true,
        value: createStorage()
    });
    Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
        referrer,
        get cookie() {
            return [...cookieJar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
        },
        set cookie(serialized) {
            const [pair, ...attributes] = serialized.split(';');
            const separator = pair.indexOf('=');
            const name = pair.slice(0, separator).trim();
            const value = pair.slice(separator + 1).trim();
            const expires = attributes.find((attribute) => attribute.trim().toLowerCase().startsWith('expires='));

            if (!value || (expires && new Date(expires.split('=').slice(1).join('=')).getTime() <= Date.now())) {
                cookieJar.delete(name);
            } else {
                cookieJar.set(name, value);
            }
        }
        }
    });

    return {
        cookieJar,
        setUrl(nextUrl) {
            window.location = new URL(nextUrl);
        },
        setReferrer(nextReferrer) {
            document.referrer = nextReferrer;
        }
    };
}

test.afterEach(() => {
    for (const [name, descriptor] of Object.entries(originalGlobals)) {
        if (descriptor) {
            Object.defineProperty(globalThis, name, descriptor);
        } else {
            delete globalThis[name];
        }
    }
});

test('does not capture data without consent by default', () => {
    const browser = installBrowser({ url: 'https://example.com/?utm_source=newsletter' });
    const tracker = new AttributionTracker();

    assert.equal(tracker.getAll(), null);
    assert.equal(browser.cookieJar.size, 0);
});

test('captures campaign data after explicit consent', () => {
    installBrowser({
        url: 'https://example.com/pricing?utm_source=newsletter&utm_medium=email&ref=partner&gclid=abc123',
        referrer: 'https://partner.example/article'
    });
    const tracker = new AttributionTracker({ consent: true });
    const data = tracker.getAll();

    assert.equal(data.utm_source, 'newsletter');
    assert.equal(data.utm_medium, 'email');
    assert.equal(data.ref, 'partner');
    assert.equal(data.gclid, 'abc123');
    assert.equal(data.referrer, 'https://partner.example/article');
    assert.equal(data.landingPage, window.location.href);
    assert.match(data.timestamp, /^\d{4}-\d{2}-\d{2}T/);
});

test('preserves first-touch values across later visits', () => {
    const browser = installBrowser({ url: 'https://example.com/?utm_source=first&utm_campaign=launch' });
    new AttributionTracker({ consent: true });

    browser.setUrl('https://example.com/?utm_source=second&utm_campaign=return');
    const tracker = new AttributionTracker({ consent: true });

    assert.equal(tracker.getAll().utm_source, 'first');
    assert.equal(tracker.getAll().utm_campaign, 'launch');
});

test('infers a referral label from an advertising click ID', () => {
    installBrowser({ url: 'https://example.com/?fbclid=abc123' });
    const tracker = new AttributionTracker({ consent: true });

    assert.equal(tracker.getRef(), 'Facebook');
});

test('infers a referral label from an external referrer', () => {
    installBrowser({
        url: 'https://example.com/signup',
        referrer: 'https://news.ycombinator.com/item?id=123'
    });
    const tracker = new AttributionTracker({ consent: true });

    assert.equal(tracker.getRef(), 'Ycombinator');
});

test('does not infer a referral label from the same site', () => {
    installBrowser({
        url: 'https://www.example.com/signup',
        referrer: 'https://example.com/pricing'
    });
    const tracker = new AttributionTracker({ consent: true });

    assert.equal(tracker.getRef(), null);
});

test('captures configured additional parameters', () => {
    installBrowser({ url: 'https://example.com/?affiliate_id=partner-42' });
    const tracker = new AttributionTracker({
        consent: true,
        additionalParams: ['affiliate_id']
    });

    assert.equal(tracker.getAll().affiliate_id, 'partner-42');
});

test('supports session storage', () => {
    installBrowser({ url: 'https://example.com/?utm_source=community' });
    const tracker = new AttributionTracker({ consent: true, useSessionStorage: true });

    assert.equal(tracker.getAll().utm_source, 'community');
    assert.equal(document.cookie, '');
});

test('clears stored data', () => {
    installBrowser({ url: 'https://example.com/?utm_source=community' });
    const tracker = new AttributionTracker({ consent: true });

    tracker.clear();
    assert.equal(tracker.getAll(), null);
});

test('returns null for malformed stored data', () => {
    installBrowser({ cookies: { attribution_data: '%7Bbroken' } });
    const tracker = new AttributionTracker({ consent: false });

    assert.equal(tracker.getAll(), null);
});

test('accepts a consent callback', () => {
    installBrowser({ url: 'https://example.com/?utm_source=callback' });
    const tracker = new AttributionTracker({ consent: () => true });

    assert.equal(tracker.getAll().utm_source, 'callback');
});

test('honors Global Privacy Control before automatic consent detection', () => {
    const browser = installBrowser({
        url: 'https://example.com/?utm_source=blocked',
        cookies: { cookie_consent: 'allow' }
    });
    navigator.globalPrivacyControl = true;
    const tracker = new AttributionTracker();

    assert.equal(tracker.getAll(), null);
    assert.equal(browser.cookieJar.has('attribution_data'), false);
});

test('honors Do Not Track before automatic consent detection', () => {
    const browser = installBrowser({
        url: 'https://example.com/?utm_source=blocked',
        cookies: { cookie_consent: 'allow' }
    });
    navigator.doNotTrack = '1';
    const tracker = new AttributionTracker();

    assert.equal(tracker.getAll(), null);
    assert.equal(browser.cookieJar.has('attribution_data'), false);
});

test('treats an explicit consent callback as authoritative', () => {
    installBrowser({ url: 'https://example.com/?utm_source=callback' });
    navigator.globalPrivacyControl = true;
    const tracker = new AttributionTracker({ consent: () => true });

    assert.equal(tracker.getAll().utm_source, 'callback');
});

const campaignMappings = {
    x1: {
        utm_source: 'twitter', utm_medium: 'social', utm_campaign: 'curates',
        utm_content: 'headline', utm_term: 'developers'
    },
    li1: { utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'launch' }
};

test('expands all five UTMs without changing the URL and infers ref', () => {
    const url = 'https://example.com/pricing?at=x1';
    installBrowser({ url });
    const tracker = new AttributionTracker({ consent: true, campaignMappings });
    assert.deepEqual(tracker.getUtmParameters(), campaignMappings.x1);
    assert.equal(tracker.getRef(), 'Twitter');
    assert.equal(tracker.getLandingPage(), url);
    assert.equal(window.location.href, url);
    assert.equal(tracker.getAll().at, undefined);
});

test('explicit UTMs including empty values override mappings', () => {
    installBrowser({ url: 'https://example.com/?at=x1&utm_campaign=special&utm_medium=&ref=partner' });
    const tracker = new AttributionTracker({ consent: true, campaignMappings });
    assert.equal(tracker.getUtmParameters().utm_campaign, 'special');
    assert.equal(tracker.getUtmParameters().utm_medium, '');
    assert.equal(tracker.getUtmParameters().utm_source, 'twitter');
    assert.equal(tracker.getRef(), 'partner');
});

test('mapped visits preserve stored values and fill missing fields in both storage modes', () => {
    for (const useSessionStorage of [false, true]) {
        const browser = installBrowser({ url: 'https://example.com/?utm_source=first' });
        new AttributionTracker({ consent: true, useSessionStorage });
        browser.setUrl('https://example.com/?at=x1');
        let tracker = new AttributionTracker({ consent: true, useSessionStorage, campaignMappings });
        assert.equal(tracker.getUtmParameters().utm_source, 'first');
        assert.equal(tracker.getUtmParameters().utm_campaign, 'curates');
        browser.setUrl('https://example.com/?at=li1&utm_campaign=override');
        tracker = new AttributionTracker({ consent: true, useSessionStorage, campaignMappings });
        assert.equal(tracker.getUtmParameters().utm_campaign, 'curates');
        tracker.clear();
        tracker.initialize();
        assert.equal(tracker.getUtmParameters().utm_source, 'linkedin');
    }
});

test('shorthand waits for consent and supports clearing after withdrawal', () => {
    const browser = installBrowser({ url: 'https://example.com/?at=x1' });
    let consent = false;
    const tracker = new AttributionTracker({ consent: () => consent, campaignMappings });
    assert.equal(browser.cookieJar.size, 0);
    consent = true;
    tracker.initialize();
    assert.deepEqual(tracker.getUtmParameters(), campaignMappings.x1);
    consent = false;
    tracker.clear();
    tracker.initialize();
    assert.equal(tracker.getAll(), null);
});

test('unknown, empty, case-mismatched and inherited codes leave ordinary capture working', () => {
    for (const code of ['unknown', '', 'X1', 'toString', '__proto__']) {
        installBrowser({ url: `https://example.com/?at=${code}&utm_source=newsletter&gclid=abc` });
        const tracker = new AttributionTracker({ consent: true, campaignMappings });
        assert.deepEqual(tracker.getUtmParameters(), { utm_source: 'newsletter' });
        assert.equal(tracker.getAdPlatformParameters().gclid, 'abc');
    }
});

test('ignores invalid mappings and limits expansion to own UTM string fields', () => {
    for (const mapping of [null, 'twitter', [], 42]) {
        installBrowser({ url: 'https://example.com/?at=x1' });
        const tracker = new AttributionTracker({ consent: true, campaignMappings: { x1: mapping } });
        assert.deepEqual(tracker.getUtmParameters(), {});
    }
    installBrowser({ url: 'https://example.com/?at=x1' });
    const mapping = Object.assign(Object.create({ utm_term: 'inherited' }), {
        utm_source: 'twitter', utm_medium: 42, utm_campaign: '',
        ref: 'override', landingPage: 'override', gclid: 'override'
    });
    const tracker = new AttributionTracker({ consent: true, campaignMappings: { x1: mapping } });
    assert.deepEqual(tracker.getUtmParameters(), { utm_source: 'twitter' });
    assert.equal(tracker.getRef(), 'Twitter');
    assert.equal(tracker.getAdPlatformParameters().gclid, undefined);
    assert.equal(tracker.getLandingPage(), window.location.href);
});

test('supports a custom campaign parameter and optional code capture', () => {
    installBrowser({ url: 'https://example.com/?campaign=x1' });
    const tracker = new AttributionTracker({
        consent: true, campaignParam: 'campaign', campaignMappings,
        additionalParams: ['campaign']
    });
    assert.deepEqual(tracker.getUtmParameters(), campaignMappings.x1);
    assert.equal(tracker.getAll().campaign, 'x1');
});

test('plain script-tag setup loads the browser build and site configuration', () => {
    installBrowser({ url: 'https://example.com/?at=x1' });
    const context = vm.createContext({ window, document, navigator, sessionStorage, URL, URLSearchParams });
    vm.runInContext(readFileSync(new URL('../docs/attribution-tracker.js', import.meta.url), 'utf8'), context);
    vm.runInContext(readFileSync(new URL('../docs/attribution-config.js', import.meta.url), 'utf8'), context);
    const data = vm.runInContext(`new window.AttributionTracker({
        ...window.attributionConfig, consent: true
    }).getUtmParameters()`, context);
    assert.deepEqual(JSON.parse(JSON.stringify(data)), {
        utm_source: 'twitter', utm_medium: 'social', utm_campaign: 'curates'
    });
});
