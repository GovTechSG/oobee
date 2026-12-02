import { createRequire } from 'module';
import printMessage from 'print-message';
import stringWidth from 'string-width';

// print-message sizes bordered boxes by string length, so double-width text
// (e.g. Japanese) overflows the right border. Measure terminal columns instead;
// ASCII text is unaffected.
const BaseMessage = createRequire(import.meta.url)('print-message/src/messages/BaseMessage');
BaseMessage.getTextLength = (text: string): number => stringWidth(text);

export default printMessage;
