import { parseHttpText } from './httpEngine';

export function reorderRequestsText(
  text: string,
  filePath: string,
  fromId: string,
  targetId: string | undefined,
  position: 'before' | 'after'
): string {
  const lines = text.split(/\r?\n/);
  const parsed = parseHttpText(text, filePath);
  if (parsed.requests.length === 0) return text;

  const requests = parsed.requests;
  const numRequests = requests.length;

  const blockStarts: number[] = [];
  for (let i = 0; i < numRequests; i++) {
    const methodLine = requests[i].startLine ?? 0;
    const prevMethodLine = i > 0 ? (requests[i - 1].startLine ?? 0) : -1;

    let blockStart = methodLine;
    for (let j = methodLine - 1; j > prevMethodLine; j--) {
      const line = lines[j];
      if (line.match(/^###/)) {
        blockStart = j;
        break;
      }
      if (line.trim() === '' || line.trim().startsWith('#')) {
        blockStart = j;
      } else if (line.match(/^@[\w.-]+\s*=/)) {
        break;
      } else {
        break;
      }
    }
    blockStarts.push(blockStart);
  }

  const preambleEnd = blockStarts.length > 0 ? blockStarts[0] : 0;
  const preamble = lines.slice(0, preambleEnd).join('\n');

  const blocks: { id: string; text: string }[] = [];
  for (let i = 0; i < numRequests; i++) {
    const start = blockStarts[i];
    const end = i < numRequests - 1 ? blockStarts[i + 1] : lines.length;
    blocks.push({ id: `${filePath}#${i}`, text: lines.slice(start, end).join('\n') });
  }

  const fromIdx = blocks.findIndex(b => b.id === fromId);
  let toIdx = targetId ? blocks.findIndex(b => b.id === targetId) : blocks.length - 1;
  if (fromIdx === -1 || toIdx === -1) {
    return text;
  }
  const [moved] = blocks.splice(fromIdx, 1);
  if (fromIdx < toIdx) {
    toIdx--;
  }
  if (position === 'after') {
    blocks.splice(toIdx + 1, 0, moved);
  } else {
    blocks.splice(toIdx, 0, moved);
  }

  let newContent = preamble ? (preamble.endsWith('\n') ? preamble : preamble + '\n') : '';
  for (let i = 0; i < blocks.length; i++) {
    let blockText = blocks[i].text;
    if (i > 0) {
      if (!blockText.trimStart().startsWith('###')) {
        blockText = '###\n' + blockText;
      }
    }
    newContent += blockText;
    if (i < blocks.length - 1 && !blockText.endsWith('\n')) {
      newContent += '\n';
    }
  }
  return newContent;
}

export function reorderRequestsByIndex(
  text: string,
  filePath: string,
  fromId: string,
  gapIndex: number
): string {
  const lines = text.split(/\r?\n/);
  const parsed = parseHttpText(text, filePath);
  const reqs = parsed.requests;
  if (reqs.length === 0) return text;

  const numRequests = reqs.length;
  const blockStarts: number[] = [];
  for (let i = 0; i < numRequests; i++) {
    const methodLine = reqs[i].startLine ?? 0;
    const prevMethodLine = i > 0 ? (reqs[i - 1].startLine ?? 0) : -1;

    let blockStart = methodLine;
    for (let j = methodLine - 1; j > prevMethodLine; j--) {
      const line = lines[j];
      if (line.match(/^###/)) {
        blockStart = j;
        break;
      }
      if (line.trim() === '' || line.trim().startsWith('#')) {
        blockStart = j;
      } else if (line.match(/^@[\w.-]+\s*=/)) {
        break;
      } else {
        break;
      }
    }
    blockStarts.push(blockStart);
  }

  const preambleEnd = blockStarts.length > 0 ? blockStarts[0] : 0;
  const preamble = lines.slice(0, preambleEnd).join('\n');

  const blocks: string[] = [];
  for (let i = 0; i < numRequests; i++) {
    const start = blockStarts[i];
    const end = i < numRequests - 1 ? blockStarts[i + 1] : lines.length;
    blocks.push(lines.slice(start, end).join('\n'));
  }

  const order = reqs.map((_, idx) => idx);
  const fromIdx = order.indexOf(Number(fromId.split('#').pop()));
  if (fromIdx === -1) return text;
  
  order.splice(fromIdx, 1);
  const insertPos = Math.max(0, Math.min(gapIndex, order.length));
  order.splice(insertPos, 0, Number(fromId.split('#').pop()));

  const orderedBlocks = order.map(idx => blocks[idx]);

  let newContent = preamble ? (preamble.endsWith('\n') ? preamble : preamble + '\n') : '';
  for (let i = 0; i < orderedBlocks.length; i++) {
    let blockText = orderedBlocks[i];
    if (i > 0) {
      if (!blockText.trimStart().startsWith('###')) {
        blockText = '###\n' + blockText;
      }
    }
    newContent += blockText;
    if (i < orderedBlocks.length - 1 && !blockText.endsWith('\n')) {
      newContent += '\n';
    }
  }
  return newContent;
}
