const roots = ['/api/catalog','/api/blog','/api/forum','/api/feed','/api/authors','/api/ads','/api/advertising'];
const references = new Set(['/api/catalog/genres','/api/catalog/tags']);
export function sitePath(url: string): string {
 let path=url.split('?')[0]??'';try{path=decodeURIComponent(path)}catch{/* Invalid URLs remain invalid. */}return path.replace(/\/+$/,'')||'/';
}
export function isPublicSiteApi(url: string): boolean {
 const path=sitePath(url);return !references.has(path)&&roots.some(root=>path===root||path.startsWith(root+'/'));
}
export function isCabinetReferenceApi(url:string): boolean {return references.has(sitePath(url));}
