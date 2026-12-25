// Out and in are checked, and methods are looser than properties.
// @expect: TS2322, TS2636
interface Producer<out T> { make(): T }
interface Consumer<in T> { take: (value: T) => void }
interface Lying<out T> { take: (value: T) => void }
declare let animals: Producer<{ name: string }>;
declare let dogs: Producer<{ name: string; bark: true }>;
declare let eatsAnimals: Consumer<{ name: string }>;
declare let eatsDogs: Consumer<{ name: string; bark: true }>;
animals = dogs;
dogs = animals;
eatsDogs = eatsAnimals;
eatsAnimals = eatsDogs;
export type { Lying };
