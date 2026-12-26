// Expected stdout lines for the examples; shared by the Blood (e2e) and JavaScript backend tests.
export const EXAMPLE_OUTPUTS: Record<string, string[]> = {
  'hello.bs': ['Hello, BloodScript!'],
  'fib.bs': [
    'fib(0) = 0  iterative = 0',
    'fib(1) = 1  iterative = 1',
    'fib(2) = 1  iterative = 1',
    'fib(3) = 2  iterative = 2',
    'fib(4) = 3  iterative = 3',
    'fib(5) = 5  iterative = 5',
    'fib(6) = 8  iterative = 8',
    'fib(7) = 13  iterative = 13',
    'fib(8) = 21  iterative = 21',
    'fib(9) = 34  iterative = 34',
    'fib(10) = 55  iterative = 55',
  ],
  'fizzbuzz.bs': [
    '1', '2', 'Fizz', '4', 'Buzz', 'Fizz', '7', '8', 'Fizz', 'Buzz',
    '11', 'Fizz', '13', '14', 'FizzBuzz', '16', '17', 'Fizz', '19', 'Buzz',
  ],
  'arrays.bs': [
    'length = 9',
    'sum = 46',
    'evens = 3',
    'Ada; Grace; Linus; ',
    'matrix[1][0] = 30',
    'matrix[0][1] = 2',
  ],
  'objects.bs': [
    'Ada is 37',
    'point = (6, 4)',
    'origin.x = 0',
    'Grace: 45',
    'Linus: 30',
  ],
  'primes.bs': [
    '2 3 5 7 11 13 17 19 23 29 31 37 41 43 47 ',
    'count = 15',
  ],
  'stdlib.bs': [
    'abs: 7 2.5',
    'min/max: 3 9 0.25 1.5',
    'sqrt: 1.5',
    'floor/ceil/round: true true true',
    'trim: [Hello, BloodScript!]',
    'startsWith/endsWith: true true',
    'contains: true false',
    'indexOf: 9 -1',
    'replace: Hello, WEBScript!',
    'split + join: Hello | BloodScript!',
    'parts: 3 -> red, blue',
    'parseInt: 42 -17 0 0',
    'parseFloat: 2.5 -0.25 true true',
    'total chars: 12',
    'jsonString: "a\\"b\\\\c\\nd"',
    'jsonString2: "tab\\there é"',
  ],
  'tour.bs': [
    'Temperature 21.5°C is comfortable',
    'while: [1][3]',
    'squares = 46 (4 items)',
    'inner x = 2',
    'outer x = 1',
    'true true true',
    'A B C',
    '41 done',
    'Ada 36 99',
  ],
};

export function expectedStdout(name: string): string {
  return EXAMPLE_OUTPUTS[name].join('\n') + '\n';
}
