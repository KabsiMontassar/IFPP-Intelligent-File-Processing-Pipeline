import { mimeTypeOf, toJson, toMetadataRow } from './metadata';

test('reads the fields Tika reports, lists included', () => {
  const row = toMetadataRow(
    { 'Content-Type': 'application/pdf', 'dc:title': 'Report', 'dc:creator': ['Ada', 'Alan'], 'xmpTPg:NPages': '3', 'dcterms:created': '2025-10-18T10:00:00Z' },
    '\n Hello  big world \n'
  );
  expect(row).toMatchObject({ content_type: 'application/pdf', title: 'Report', author: 'Ada, Alan', page_count: 3, word_count: 3, extracted_text: 'Hello  big world' });
  expect(row.created_date.toISOString()).toBe('2025-10-18T10:00:00.000Z');
});

test('leaves out what is missing or unreadable', () => {
  const row = toMetadataRow({ 'dcterms:created': 'yesterday', 'xmpTPg:NPages': 'many' }, '');
  expect(row.created_date).toBeUndefined();
  expect(row.page_count).toBeUndefined();
  expect(row.extracted_text).toBeUndefined();
});

test('removes the null characters that PostgreSQL refuses', () => {
  expect(toMetadataRow({ 'dc:title': 'a\u0000b' }, 'c\u0000d')).toMatchObject({ title: 'ab', extracted_text: 'cd' });
  expect(toJson({ a: 'x\u0000y' })).toBe('{"a":"xy"}');
});

test('the type comes from the extension, in capitals too', () => {
  expect(mimeTypeOf('Holiday.MP4')).toBe('video/mp4');
  expect(mimeTypeOf('notes')).toBe('application/octet-stream');
});
