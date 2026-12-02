import { parseSyncEtag } from '@depot/core/utils/sync';
import { SaxesParser } from 'saxes';
import type { S3ListPage } from './s3.js';

export function parseS3ListPage(xml: string, prefix: string, cursor?: string): S3ListPage {
  const fail = (): never => {
    throw new Error('Invalid storage page');
  };
  if (new TextEncoder().encode(xml).byteLength > 262144) fail();
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  const fields = new Map<string, string>();
  const keys: string[] = [];
  let key: string | undefined;
  let etag: string | undefined;
  const etags: Record<string, string> = {};
  let root = false;
  const scalars = ['Prefix', 'IsTruncated', 'NextContinuationToken'];
  parser.on('doctype', fail);
  parser.on('error', fail);
  parser.on('opentag', (tag) => {
    const parent = stack.at(-1);
    if (!stack.length) {
      if (root || tag.local !== 'ListBucketResult') fail();
      root = true;
    }
    if (tag.uri !== '' && tag.uri !== 'http://s3.amazonaws.com/doc/2006-03-01/') fail();
    if (scalars.includes(tag.local)) {
      if (stack.length !== 1 || fields.has(tag.local)) fail();
      fields.set(tag.local, '');
    }
    if (tag.local === 'Contents') {
      if (stack.length !== 1) fail();
      key = undefined;
      etag = undefined;
    }
    if (tag.local === 'Key') {
      if (parent !== 'Contents' || stack.length !== 2 || key !== undefined) fail();
      key = '';
    }
    if (tag.local === 'ETag') {
      if (parent !== 'Contents' || stack.length !== 2 || etag !== undefined) fail();
      etag = '';
    }
    if (parent && (scalars.includes(parent) || parent === 'Key' || parent === 'ETag')) fail();
    stack.push(tag.local);
  });
  const text = (value: string) => {
    const name = stack.at(-1)!;
    if (scalars.includes(name)) fields.set(name, fields.get(name)! + value);
    else if (name === 'Key') key += value;
    else if (name === 'ETag') etag += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', (tag) => {
    if (tag.local === 'Contents') {
      if (!key || !key.startsWith(prefix) || keys.includes(key) || keys.length >= 20) fail();
      keys.push(key!);
      if (etag !== undefined) etags[key!] = parseSyncEtag(etag);
    }
    stack.pop();
  });
  parser.write(xml).close();
  const truncated = fields.get('IsTruncated');
  const next = fields.get('NextContinuationToken');
  if (!root || fields.get('Prefix') !== prefix || !['true', 'false'].includes(truncated!)) fail();
  if (
    truncated === 'true'
      ? !next || next.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(next) || next === cursor
      : next !== undefined
  )
    fail();
  return {
    keys,
    nextCursor: truncated === 'true' ? next! : null,
    ...(Object.keys(etags).length ? { etags } : {})
  };
}
