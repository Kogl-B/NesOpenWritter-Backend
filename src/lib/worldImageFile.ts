/** Validate actual bytes before storing a browser upload. */
export function worldImageBytes(body: Buffer, type: string) {
  if (type === 'image/webp') return body.length >= 12 && body.subarray(0, 4).toString() === 'RIFF' && body.subarray(8, 12).toString() === 'WEBP';
  if (type === 'image/png') return body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (type === 'image/jpeg') return body.length >= 3 && body[0] === 255 && body[1] === 216 && body[2] === 255;
  if (type === 'image/gif') return ['GIF87a','GIF89a'].includes(body.subarray(0,6).toString());
  return false;
}
