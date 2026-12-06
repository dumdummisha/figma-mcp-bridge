// The sandbox serializer the tests import reads figma.base64Encode. The full Plugin API typings declare browser
// timers that clash with Node's in one program, so the test program declares only what it uses.
declare const figma: { base64Encode(data: Uint8Array): string }
