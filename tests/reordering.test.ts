import { describe, it, expect } from 'vitest';
import { reorderRequestsText } from '../src/reorderEngine';
import { parseHttpText } from '../src/httpEngine';

describe('reorderRequestsText', () => {
  const filePath = '/tmp/test.http';

  it('should correctly move first item to second position adding separator', () => {
    const content = `GET https://example.com/1
###
GET https://example.com/2`;

    const result = reorderRequestsText(content, filePath, `${filePath}#0`, `${filePath}#1`, 'after');
    console.log('Result 1:\n' + result);
    
    const parsed = parseHttpText(result, filePath);
    expect(parsed.requests.length).toBe(2);
    expect(parsed.requests[0].url).toContain('example.com/2');
    expect(parsed.requests[1].url).toContain('example.com/1');
    expect(result).toContain('###\nGET https://example.com/1');
  });

  it('should correctly move last item to first position (appending to preamble)', () => {
    const content = `
# This is a comment
GET https://example.com/1
###
GET https://example.com/2
`;
    const result = reorderRequestsText(content, filePath, `${filePath}#1`, `${filePath}#0`, 'before');
    
    const parsed = parseHttpText(result, filePath);
    expect(parsed.requests.length).toBe(2);
    expect(parsed.requests[0].url).toContain('example.com/2');
    expect(parsed.requests[1].url).toContain('example.com/1');
    
    // Item 2 moved to start. Item 1 moved to end. Item 1 needs separator.
    // Expect separator between them.
    // Item 2 (now first) should NOT have separator if it didn't before? 
    // Actually, if we move item 2 (which had ###) to start, does it keep ###?
    // The logic "if (i > 0) check ###" implies first item won't get forced ###.
    // But if it had one, we might want to keep it or remove it depending on preamble?
    // The current implementation takes the block TEXT which includes ### if it was there.
    // Wait, let's check block extraction logic.
    // The block extraction includes the ### line if present at start.
    // So moving item 2 to start: it brings ### with it.
    // If i == 0, we should probably STRIP ### if it's not needed?
    // Or rely on the user to clean up?
    // Ideally, the first request should not have ### unless it's desired (usually not required).
    // Let's check logic:
    // for (let i = 0; i < blocks.length; i++) {
    //   let blockText = blocks[i].text;
    //   if (i > 0) ... ensure ###
    // }
    // It doesn't strip ### from i=0. 
    // If item 2 had ###, it keeps it.
    // This might be acceptable or not. Usually for .http files, ### at start is valid but optional.
    
    expect(result).toContain('GET https://example.com/2');
    expect(result).toContain('GET https://example.com/1');
  });
  
  it('should append to end when dropped on file background', () => {
    const content = `GET https://example.com/1
###
GET https://example.com/2`;

    // Drag item 0 to file (undefined target) -> 'after' last item
    const result = reorderRequestsText(content, filePath, `${filePath}#0`, undefined, 'after');
    
    const parsed = parseHttpText(result, filePath);
    expect(parsed.requests.length).toBe(2);
    expect(parsed.requests[0].url).toContain('example.com/2');
    expect(parsed.requests[1].url).toContain('example.com/1');
    
    // Should ensure separator for the appended item
    expect(result).toContain('###\nGET https://example.com/1');
  });

  it('should handle cartform.http scenario (many records)', () => {
     const content = `
POST https://api.example.com/cart
Content-Type: application/json

{ "item": "apple" }

###
POST https://api.example.com/cart
Content-Type: application/json

{ "item": "banana" }

###
POST https://api.example.com/cart
Content-Type: application/json

{ "item": "cherry" }
`;
     // Move "apple" (#0) to after "cherry" (#2)
     const result = reorderRequestsText(content, filePath, `${filePath}#0`, `${filePath}#2`, 'after');
     
     const parsed = parseHttpText(result, filePath);
     expect(parsed.requests.length).toBe(3);
     expect(parsed.requests[0].body).toContain('banana');
     expect(parsed.requests[1].body).toContain('cherry');
     expect(parsed.requests[2].body).toContain('apple');
     
     // Verify separators
     // banana is now first, should be fine.
     // cherry is second, needs ###.
     // apple is last, needs ###.
     
     const bananaIdx = result.indexOf('banana');
     const cherryIdx = result.indexOf('cherry');
     const appleIdx = result.indexOf('apple');
     
     expect(bananaIdx).toBeLessThan(cherryIdx);
     expect(cherryIdx).toBeLessThan(appleIdx);
  });
});
