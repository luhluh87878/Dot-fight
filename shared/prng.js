// Mulberry32 deterministic PRNG so the authoritative server produces
// reproducible random event orderings and map layouts from a seed.
export class SeededRNG {
  constructor(seed = Date.now()) {
    this.initialSeed = seed >>> 0;
    this.state = this.initialSeed || 1;
  }

  next() {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  nextInt(minInclusive, maxExclusive) {
    return minInclusive + Math.floor(this.next() * (maxExclusive - minInclusive));
  }

  nextRange(min, max) {
    return min + this.next() * (max - min);
  }

  shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = array[i];
      array[i] = array[j];
      array[j] = tmp;
    }
    return array;
  }
}
