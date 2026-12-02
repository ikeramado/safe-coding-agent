/** The sum of a list of numbers. */
function sum(numbers) {
  return numbers.slice(1).reduce((total, number) => total + number, 0);
}

module.exports = { sum };
