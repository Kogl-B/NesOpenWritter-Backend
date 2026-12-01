import { createHash } from 'node:crypto';
import { coverHref } from './ai/place.js';
import { portraitStorageUrl } from './portraitThumb.js';
import { bookSettingsRecord } from './bookSettings.js';

export function universeBookPreview(book: {id:string;name:string;settings:unknown}, universeId:string,storageBase?:string) {
 const settings = bookSettingsRecord(book.settings);
 const source = coverHref(settings.cover);
 const version = source ? createHash('sha256').update(source).digest('hex').slice(0,16) : '';
 return {id:book.id,name:book.name,structure:settings.structure==='chapters'?'chapters':'chapters-scenes',
 cover:source&&!source.startsWith('data:')&&!portraitStorageUrl(source,storageBase)?source:source?`/api/projects/${encodeURIComponent(universeId)}/universe-cover/${encodeURIComponent(book.id)}?v=${version}`:''};
}
