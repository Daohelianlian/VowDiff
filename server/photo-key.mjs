/**
 * Canonical match key for a camera filename. The stored photo ID remains
 * independent of its filenames so a user-selected replacement can be renamed.
 */
export function photoKey(filename) {
  const stem = filename.replace(/\.[^.]+$/, '').normalize('NFKC').toLowerCase().trim();
  const key = stem.replace(/(?:[\s_.\-]*(?:\(\d+\)|\((?:原图|初修|精修)\)|原图|初修|精修|副本|拷贝|copy|edited|retouched|v\d+))+$/i, '')
    .replace(/[\s_.\-]+/g, '');
  return /^\d+$/.test(key) ? key.replace(/^0+(?=\d)/, '') : key;
}
