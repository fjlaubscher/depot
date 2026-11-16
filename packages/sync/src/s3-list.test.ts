import { expect, it } from 'vitest';
import { parseS3ListPage } from './s3-list.js';
const prefix = 'accounts/a/rosters/';
const page = (contents = '', truncated = 'false', tail = '') =>
  `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Prefix>${prefix}</Prefix><IsTruncated>${truncated}</IsTruncated>${contents}${tail}</ListBucketResult>`;
it('decodes_namespaced_pages_and_preserves_empty_continuations', () => {
  expect(
    parseS3ListPage(page(`<Contents><Key>${prefix}id.json</Key><Size>1</Size></Contents>`), prefix)
  ).toEqual({ keys: [prefix + 'id.json'], nextCursor: null });
  expect(
    parseS3ListPage(
      page('', 'true', '<NextContinuationToken>a&amp;&#43;&amp;amp;</NextContinuationToken>'),
      prefix
    )
  ).toEqual({ keys: [], nextCursor: 'a&+&amp;' });
});
it('rejects_malformed_or_ambiguous_pages', () => {
  for (const xml of [
    page().slice(0, -1),
    '<!DOCTYPE x>' + page(),
    page().replace('false', 'yes'),
    page().replace('<IsTruncated>false</IsTruncated>', ''),
    page('', 'true'),
    page('', 'true', '<NextContinuationToken>old</NextContinuationToken>'),
    page('<Prefix>other</Prefix>'),
    page('<IsTruncated>false</IsTruncated>'),
    page(
      '',
      'true',
      '<NextContinuationToken>a</NextContinuationToken><NextContinuationToken>b</NextContinuationToken>'
    ),
    page('<Contents/>'),
    page('<foreign:Contents xmlns:foreign="https://foreign.example"/>'),
    page().replace(prefix, 'foreign/'),
    page('<Contents><Key>foreign/id.json</Key></Contents>'),
    page(`<Contents><Key>${prefix}a</Key><Key>${prefix}b</Key></Contents>`),
    page(`<Contents><Key>${prefix}a</Key></Contents>`.repeat(21))
  ])
    expect(() => parseS3ListPage(xml, prefix, 'old')).toThrow();
});
