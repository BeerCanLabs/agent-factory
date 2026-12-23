// GAP-430, TSK-525: the skill builder's SK1.network check skips well-known namespace identifiers, and only those.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isNamespaceAt, isNamespaceUri } from './skill-builder.js';

describe('SK1.network namespace identifiers (GAP-430)', () => {
  it('SK1 a JSON Schema $schema and the W3C XML namespaces are names, not hosts', () => {
    for (const uri of [
      'https://json-schema.org/draft/2020-12/schema',
      'http://json-schema.org/draft-07/schema#',
      'https://json-schema.org/schema',
      'http://www.w3.org/2000/svg',
      'http://www.w3.org/1999/xlink',
      'http://www.w3.org/1999/xhtml',
      'http://www.w3.org/XML/1998/namespace',
      'http://www.w3.org/2000/xmlns/',
      'http://www.w3.org/1998/Math/MathML',
    ]) assert.equal(isNamespaceUri(uri), true, uri);
  });

  it('SK1 any other path on those hosts, or any other host, is still a hard-coded host', () => {
    for (const uri of [
      'https://json-schema.org/other',
      'https://json-schema.org/draft/2020-12/schema/../../evil',
      'https://www.w3.org/2000/svg-evil',
      'https://www.w3.org/2000/svg/x',
      'https://www.w3.org/',
      'https://json-schema.org.evil.com/schema',
      'https://api.example.com/schema',
    ]) assert.equal(isNamespaceUri(uri), false, uri);
  });

  it('SK1 a namespace URI is exempt only where a namespace id goes, never as a URL that is fetched', () => {
    const at = (line: string, uri: string) => isNamespaceAt(line, line.indexOf(uri), uri);
    assert.equal(at('<svg xmlns="http://www.w3.org/2000/svg">', 'http://www.w3.org/2000/svg'), true);
    assert.equal(at('<svg xmlns:xlink=\'http://www.w3.org/1999/xlink\'>', 'http://www.w3.org/1999/xlink'), true);
    assert.equal(at('  "$schema": "https://json-schema.org/draft/2020-12/schema",', 'https://json-schema.org/draft/2020-12/schema'), true);
    assert.equal(at('fetch("http://www.w3.org/2000/svg")', 'http://www.w3.org/2000/svg'), false);
    assert.equal(at('urlopen("https://json-schema.org/draft/2020-12/schema")', 'https://json-schema.org/draft/2020-12/schema'), false);
    assert.equal(at('"$id": "https://json-schema.org/draft/2020-12/schema"', 'https://json-schema.org/draft/2020-12/schema'), false);
  });
});
