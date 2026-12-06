import { BadRequestException } from '@nestjs/common';
import { SpecFieldType } from './sales-contract.enum';
import { SpecFieldDef, cleanSpecValues, missingRequired, prefillFromInvoiceLine } from './spec-values.util';

const field = (key: string, type: SpecFieldType, extra: Partial<SpecFieldDef> = {}): SpecFieldDef => ({
  key, labelAr: key, labelEn: null, type, required: false, options: null, unit: null, validation: null, ...extra,
});

const opts = [{ value: 'oak', labelAr: 'بلوط' }, { value: 'mdf', labelAr: 'MDF' }];
const fields: SpecFieldDef[] = [
  field('dimensions', SpecFieldType.TEXT, { required: true }),
  field('width', SpecFieldType.NUMBER, { validation: { min: 10, max: 300 } }),
  field('wood', SpecFieldType.SELECT, { options: opts }),
  field('extras', SpecFieldType.MULTISELECT, { options: opts }),
  field('glass', SpecFieldType.CHECKBOX, { required: true }),
  field('color', SpecFieldType.COLOR),
  field('special_instructions', SpecFieldType.TEXTAREA),
];

describe('cleanSpecValues', () => {
  it('keeps only snapshot keys, trims and normalises each type', () => {
    const out = cleanSpecValues(fields, {
      dimensions: '  200x90  ', width: '120,5', wood: 'oak', extras: ['mdf', 'mdf'], glass: 'true', color: '#a0522d', hacker: 'x',
    });
    expect(out).toEqual({ dimensions: '200x90', width: 120.5, wood: 'oak', extras: ['mdf'], glass: true, color: '#A0522D' });
  });

  it('skips empty values', () => {
    expect(cleanSpecValues(fields, { dimensions: '  ', extras: [], width: null })).toEqual({});
    expect(cleanSpecValues(fields, null)).toEqual({});
  });

  it.each([
    [{ width: 'abc' }],
    [{ width: 5 }],
    [{ width: 301 }],
    [{ wood: 'pine' }],
    [{ extras: ['oak', 'pine'] }],
    [{ color: 'red' }],
    [{ dimensions: 'x'.repeat(2001) }],
  ])('rejects invalid input %j', (input) => {
    expect(() => cleanSpecValues(fields, input)).toThrow(BadRequestException);
  });

  it('names the field in the error', () => {
    expect(() => cleanSpecValues(fields, { wood: 'pine' })).toThrow('«wood»: اختيار غير موجود في القائمة');
  });
});

describe('missingRequired', () => {
  it('lists required non-checkbox fields without a value', () => {
    expect(missingRequired(fields, {}).map((f) => f.key)).toEqual(['dimensions']);
    expect(missingRequired(fields, { dimensions: '200x90' })).toEqual([]);
  });
});

describe('prefillFromInvoiceLine', () => {
  it('maps invoice free text into matching text keys and hex colours into the colour field', () => {
    const out = prefillFromInvoiceLine(fields, { dimensions: '200x90', color: '#00ff00', specifications: 'no handles', material: 'oak' });
    expect(out).toEqual({ dimensions: '200x90', special_instructions: 'no handles', color: '#00FF00' });
  });

  it('ignores a non-hex colour for the colour picker', () => {
    expect(prefillFromInvoiceLine(fields, { color: 'بني' })).toEqual({});
  });
});
