import { createRequire } from 'module';
import printMessage from 'print-message';
import stringWidth from 'string-width';

// print-message sizes bordered boxes by string length, so double-width text
// (e.g. Japanese) overflows the right border. Measure terminal columns instead;
// ASCII text is unaffected. This reaches into print-message internals, so if a
// future version moves them, keep the stock (misaligned) boxes rather than crash.
try {
  const BaseMessage = createRequire(import.meta.url)('print-message/src/messages/BaseMessage');
  if (typeof BaseMessage?.getTextLength === 'function') {
    BaseMessage.getTextLength = (text: string): number => stringWidth(text);
  }
} catch {
  // stock behaviour
}

export default printMessage;
