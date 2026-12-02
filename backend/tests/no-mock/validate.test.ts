import { ValidationError } from '../../src/common/errors';
import {
  type Parser,
  fields,
  isoDate,
  numberInRange,
  objectId,
  objectList,
  oneOf,
  oneOfMany,
  optionalText,
  parseInput,
  text,
} from '../../src/common/middleware/validate';

const COLORS = ['red', 'green', 'blue'] as const;
const OBJECT_ID = '507f1f77bcf86cd799439011';

// What the action threw, or undefined when it returned normally
function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

// Interface objectList
describe('Unmocked: objectList', () => {
  // Input: a list of 2 objects with an expected length of 2; an empty list with an expected length of 0
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: each entry is converted to a field map, in order
  // Expected output: [Map{label: "one"}, Map{label: "two"}]; []
  test('returns fields for exactly the requested number of objects, including an empty list', () => {
    expect(objectList(fields({ rows: [{ label: 'one' }, { label: 'two' }] }), 'rows', 2))
      .toEqual([new Map([['label', 'one']]), new Map([['label', 'two']])]);
    expect(objectList(fields({ rows: [] }), 'rows', 0)).toEqual([]);
  });

  // Input: rows that are undefined, null, an object, a string, an empty array, or 3 objects, with an expected length of 2
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError is thrown
  // Expected output: details ["rows must contain exactly 2 items"]
  test.each([undefined, null, {}, 'rows', [], [{}, {}, {}]])('rejects a missing, non-array or wrong-length list: %j', rows => {
    expect(thrownBy(() => objectList(fields({ rows }), 'rows', 2)))
      .toEqual(expect.objectContaining({ details: ['rows must contain exactly 2 items'] }));
  });

  // Input: a list of 2 where the second entry is null
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError is thrown instead of dropping the entry
  // Expected output: details ["rows[1] must be an object"]
  test('reports the index of a malformed entry instead of silently dropping it', () => {
    expect(thrownBy(() => objectList(fields({ rows: [{ label: 'valid' }, null] }), 'rows', 2)))
      .toEqual(expect.objectContaining({ details: ['rows[1] must be an object'] }));
  });
});

function f(entries: Record<string, unknown>) {
  return fields(entries);
}

// expect.objectContaining is typed any; give toThrow a typed matcher for the expected details
function errorWithDetails(details: string[]): Error {
  const matcher: Error = expect.objectContaining({ details });
  return matcher;
}

// Interface: parseInput
describe('Unmocked: parseInput', () => {
  // Input: a parser and some data
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: the parser's result is returned; its errors propagate
  // Expected output: parser output / ValidationError
  test('Delegates to the parser', () => {
    const parser: Parser<number> = (data) => {
      if (typeof data !== 'number') throw new ValidationError(['not a number']);
      return data * 2;
    };

    expect(parseInput(parser, 21)).toBe(42);
    expect(() => parseInput(parser, 'x')).toThrow(ValidationError);
  });
});

// Interface: fields
describe('Unmocked: fields', () => {
  // Input: a plain object
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: every entry of the object is available by key
  // Expected output: a map of its entries
  test('Converts an object to a map', () => {
    expect(fields({ a: 1 }).get('a')).toBe(1);
  });

  // Input: non-object / null / array, with and without a custom name
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError mentioning the name
  // Expected output: throws ValidationError
  test.each([['string'], [null], [[1, 2]], [undefined], [5]])('Rejects %j', (data) => {
    expect(() => fields(data)).toThrow(ValidationError);
  });

  // Input: null with the name "params", then null with no name
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError thrown
  // Expected output: details ["params must be an object"]; details ["body must be an object"]
  test('Error message uses the supplied name', () => {
    expect(() => fields(null, 'params')).toThrow(
      errorWithDetails(['params must be an object']),
    );
    expect(() => fields(null)).toThrow(errorWithDetails(['body must be an object']));
  });
});

// Interface: text
describe('Unmocked: text', () => {
  // Input: string with surrounding whitespace
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: surrounding whitespace is removed
  // Expected output: trimmed string
  test('Trims valid text', () => {
    expect(text(f({ k: '  hi  ' }), 'k', 5)).toBe('hi');
  });

  // Input: missing / non-string / blank / too long (measured after trimming)
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{}], [{ k: 5 }], [{ k: '   ' }], [{ k: 'abcdef' }], [{ k: '  abcdef  ' }]])('Rejects %j', (body) => {
    expect(() => text(f(body), 'k', 5)).toThrow(ValidationError);
  });

  // Input: text whose trimmed length equals the limit
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: accepted
  // Expected output: "abcde"
  test('Accepts text exactly at the limit', () => {
    expect(text(f({ k: ' abcde ' }), 'k', 5)).toBe('abcde');
  });
});

// Interface: optionalText
describe('Unmocked: optionalText', () => {
  // Input: missing key / null
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: an absent optional value is not an error
  // Expected output: empty string
  test.each([[{}], [{ k: null }]])('Defaults %j to an empty string', (body) => {
    expect(optionalText(f(body), 'k', 5)).toBe('');
  });

  // Input: string with whitespace, empty string
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: surrounding whitespace is removed; an empty string stays empty
  // Expected output: trimmed string
  test('Trims provided text', () => {
    expect(optionalText(f({ k: '  hi ' }), 'k', 5)).toBe('hi');
    expect(optionalText(f({ k: '' }), 'k', 5)).toBe('');
  });

  // Input: non-string / over the limit
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{ k: 5 }], [{ k: 'abcdef' }]])('Rejects %j', (body) => {
    expect(() => optionalText(f(body), 'k', 5)).toThrow(ValidationError);
  });
});

// Interface: numberInRange
describe('Unmocked: numberInRange', () => {
  // Input: numbers inside the range, including both bounds
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: both bounds are inclusive
  // Expected output: the number
  test.each([[-10], [0], [10]])('Accepts %p', (n) => {
    expect(numberInRange(f({ k: n }), 'k', -10, 10)).toBe(n);
  });

  // Input: missing / string / NaN / Infinity / below min / above max
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{}], [{ k: '5' }], [{ k: Number.NaN }], [{ k: Infinity }], [{ k: -11 }], [{ k: 11 }]])(
    'Rejects %j',
    (body) => {
      expect(() => numberInRange(f(body), 'k', -10, 10)).toThrow(ValidationError);
    },
  );
});

// Interface: oneOf
describe('Unmocked: oneOf', () => {
  // Input: an allowed value
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: a listed value is accepted unchanged
  // Expected output: the value
  test('Accepts allowed values', () => {
    expect(oneOf(f({ k: 'green' }), 'k', COLORS)).toBe('green');
  });

  // Input: missing / unlisted / wrong type
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError listing the allowed values
  // Expected output: details ["k must be one of red, green, blue"]
  test.each([[{}], [{ k: 'pink' }], [{ k: 1 }]])('Rejects %j', (body) => {
    expect(() => oneOf(f(body), 'k', COLORS)).toThrow(
      errorWithDetails(['k must be one of red, green, blue']),
    );
  });
});

// Interface: oneOfMany
describe('Unmocked: oneOfMany', () => {
  // Input: missing key
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: an absent optional list is not an error
  // Expected output: empty array
  test('Defaults to an empty array', () => {
    expect(oneOfMany(f({}), 'k', COLORS, 2)).toEqual([]);
  });

  // Input: array of allowed values within the limit
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: listed values within the item limit are accepted, as is an empty array
  // Expected output: the same values
  test('Accepts allowed values', () => {
    expect(oneOfMany(f({ k: ['red', 'blue'] }), 'k', COLORS, 2)).toEqual(['red', 'blue']);
    expect(oneOfMany(f({ k: [] }), 'k', COLORS, 2)).toEqual([]);
  });

  // Input: not an array / too many items / an invalid item
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{ k: 'red' }], [{ k: null }], [{ k: ['red', 'green', 'blue'] }], [{ k: ['red', 'pink'] }]])(
    'Rejects %j',
    (body) => {
      expect(() => oneOfMany(f(body), 'k', COLORS, 2)).toThrow(ValidationError);
    },
  );
});

// Interface: isoDate
describe('Unmocked: isoDate', () => {
  // Input: ISO-8601 date-time strings
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: date-times with Z, with an offset, or without seconds are accepted
  // Expected output: the unchanged string
  test.each([['2026-11-02T10:30:00Z'], ['2026-11-02T10:30:00.000+00:00'], ['2026-11-02T10:30']])(
    'Accepts %s',
    (value) => {
      expect(isoDate(f({ k: value }), 'k')).toBe(value);
    },
  );

  // Input: missing / non-string / wrong format / unparseable date
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{}], [{ k: 20261102 }], [{ k: '2026-11-02' }], [{ k: 'tomorrow' }], [{ k: '2026-13-45T99:99' }]])(
    'Rejects %j',
    (body) => {
      expect(() => isoDate(f(body), 'k')).toThrow(ValidationError);
    },
  );
});

// Interface: objectId
describe('Unmocked: objectId', () => {
  // Input: 24-hex strings in either case
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: hex digits are accepted in lower or upper case
  // Expected output: the unchanged string
  test.each([[OBJECT_ID], [OBJECT_ID.toUpperCase()]])('Accepts %s', (value) => {
    expect(objectId(f({ k: value }), 'k')).toBe(value);
  });

  // Input: missing / non-string / wrong length / non-hex
  // Expected status code: N/A (function call; ValidationError maps to 400)
  // Expected behavior: ValidationError
  // Expected output: throws ValidationError
  test.each([[{}], [{ k: 5 }], [{ k: '507f1f77' }], [{ k: 'z'.repeat(24) }]])('Rejects %j', (body) => {
    expect(() => objectId(f(body), 'k')).toThrow(ValidationError);
  });
});
