/**
 * Property: updater diagnostics never carry URL credentials.
 *
 * For every update error whose message (or HTTP status text) contains a URL with user
 * info — `scheme://user:password@host/path`, as electron-updater reports a failing feed or
 * download URL — `getUpdaterErrorDetails` and `formatUpdaterError` contain neither the user
 * nor the password, whatever text, markup or `Data:` payload surrounds it and whether or not
 * the error carries an HTTP status. Outside an HTML page the details still show the URL's
 * path, so the law is not met by dropping the URL (or the whole message).
 *
 * The credentials are drawn from every character URL user info may hold unescaped (letters,
 * digits, `-._~`) and `%`.
 *
 * No past bug is claimed. #3255 (73083f337d) and 935b5d211d each made updater diagnostics
 * strip URL credentials, but each alone is redundant with the other today: reverting either
 * commit leaves this property green, so neither can be claimed. It stands as a regression
 * guard for the combined behavior.
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { formatUpdaterError, getUpdaterErrorDetails } from './utils';

// Distinctive tokens so a hit cannot come from the surrounding text.
const secret = fc.stringMatching(/^[A-Za-z0-9._~%-]{6,16}$/).map((s) => `Zq${s}`);
const host = fc.constantFrom('updates.example.com', 'r2.example.dev', '10.0.0.7:8443');
const scheme = fc.constantFrom('https', 'http');
// An HTML error page is cut from the details as a whole, URL included.
const HTML_PAGE = '<html><body>';
const around = fc.constantFrom(
  'Cannot download ',
  'net::ERR_FAILED at ',
  'Error: HttpError: 404 \n "method: GET url: ',
  HTML_PAGE,
  ''
);
const after = fc.constantFrom('', ' Data: {"x":1}', '"\n Headers: {}', '/latest.yml failed');

describe('updater error diagnostics (property)', () => {
  it('never include URL credentials', () => {
    fc.assert(
      fc.property(
        secret,
        secret,
        scheme,
        host,
        around,
        after,
        fc.boolean(),
        fc.constantFrom('message', 'statusText'),
        (user, password, sch, h, before, tail, withStatus, where) => {
          const url = `${sch}://${user}:${password}@${h}/feed/latest.yml`;
          const text = `${before}${url}${tail}`;
          const error = Object.assign(new Error(where === 'message' ? text : 'update failed'), {
            ...(withStatus ? { statusCode: 403 } : {}),
            ...(where === 'statusText' ? { statusCode: 403, statusMessage: text } : {}),
          });
          const details = getUpdaterErrorDetails(error);
          for (const out of [details, formatUpdaterError(error)]) {
            if (out.includes(user) || out.includes(password)) {
              throw new Error(`credentials leaked: ${JSON.stringify(out)}`);
            }
          }
          // Not by dropping the URL: outside an HTML page the details still name the feed path.
          if (before !== HTML_PAGE && !details.includes('/feed/latest.yml')) {
            throw new Error(`URL dropped from the details: ${JSON.stringify(details)}`);
          }
        }
      )
    );
  });
});
