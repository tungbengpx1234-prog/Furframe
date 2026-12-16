/** Listing codes the adoption model expects.
 * Breed and state ids follow the 2019 PetFinder dictionary.
 * Only a short, common subset is offered in the form.
 * The full competition tables are not shipped.
 */

export type Breed = { id: number; type: 1 | 2; name: string };

export const BREEDS: Breed[] = [
  { id: 307, type: 1, name: "Mixed Breed" },
  { id: 141, type: 1, name: "Labrador Retriever" },
  { id: 239, type: 1, name: "Yellow Labrador Retriever" },
  { id: 31, type: 1, name: "Black Labrador Retriever" },
  { id: 64, type: 1, name: "Chocolate Labrador Retriever" },
  { id: 109, type: 1, name: "Golden Retriever" },
  { id: 103, type: 1, name: "German Shepherd Dog" },
  { id: 205, type: 1, name: "Shih Tzu" },
  { id: 179, type: 1, name: "Poodle" },
  { id: 215, type: 1, name: "Standard Poodle" },
  { id: 218, type: 1, name: "Terrier" },
  { id: 128, type: 1, name: "Jack Russell Terrier" },
  { id: 20, type: 1, name: "Beagle" },
  { id: 189, type: 1, name: "Rottweiler" },
  { id: 182, type: 1, name: "Pug" },
  { id: 60, type: 1, name: "Chihuahua" },
  { id: 206, type: 1, name: "Siberian Husky" },
  { id: 119, type: 1, name: "Husky" },
  { id: 173, type: 1, name: "Pit Bull Terrier" },
  { id: 78, type: 1, name: "Doberman Pinscher" },
  { id: 100, type: 1, name: "French Bulldog" },
  { id: 75, type: 1, name: "Dachshund" },
  { id: 240, type: 1, name: "Yorkshire Terrier" },
  { id: 229, type: 1, name: "Welsh Springer Spaniel" },
  { id: 88, type: 1, name: "English Springer Spaniel" },
  { id: 39, type: 1, name: "Border Collie" },
  { id: 16, type: 1, name: "Australian Shepherd" },
  { id: 44, type: 1, name: "Boxer" },
  { id: 69, type: 1, name: "Cocker Spaniel" },
  { id: 152, type: 1, name: "Miniature Pinscher" },
  { id: 147, type: 1, name: "Maltese" },
  { id: 178, type: 1, name: "Pomeranian" },
  { id: 266, type: 2, name: "Domestic Short Hair" },
  { id: 265, type: 2, name: "Domestic Medium Hair" },
  { id: 264, type: 2, name: "Domestic Long Hair" },
  { id: 299, type: 2, name: "Tabby" },
  { id: 292, type: 2, name: "Siamese" },
  { id: 285, type: 2, name: "Persian" },
  { id: 243, type: 2, name: "American Shorthair" },
  { id: 247, type: 2, name: "Bengal" },
  { id: 276, type: 2, name: "Maine Coon" },
  { id: 288, type: 2, name: "Ragdoll" },
  { id: 254, type: 2, name: "Calico" },
  { id: 303, type: 2, name: "Tortoiseshell" },
  { id: 306, type: 2, name: "Tuxedo" },
  { id: 289, type: 2, name: "Russian Blue" },
  { id: 251, type: 2, name: "British Shorthair" },
  { id: 283, type: 2, name: "Oriental Short Hair" },
];

export const COLORS: { id: number; name: string }[] = [
  { id: 1, name: "Black" },
  { id: 2, name: "Brown" },
  { id: 3, name: "Golden" },
  { id: 4, name: "Yellow" },
  { id: 5, name: "Cream" },
  { id: 6, name: "Gray" },
  { id: 7, name: "White" },
];

/** StateID values from the 2019 state dictionary. Selangor was the most common. */
export const STATES: { id: number; name: string }[] = [
  { id: 41326, name: "Selangor" },
  { id: 41401, name: "Kuala Lumpur" },
  { id: 41336, name: "Johor" },
  { id: 41327, name: "Pulau Pinang" },
  { id: 41330, name: "Perak" },
  { id: 41325, name: "Kedah" },
  { id: 41324, name: "Melaka" },
  { id: 41332, name: "Negeri Sembilan" },
  { id: 41335, name: "Pahang" },
  { id: 41380, name: "Perlis" },
  { id: 41367, name: "Kelantan" },
  { id: 41361, name: "Terengganu" },
  { id: 41345, name: "Sabah" },
  { id: 41342, name: "Sarawak" },
  { id: 41415, name: "Labuan" },
];

export const DEFAULT_STATE = 41326;

export const RESCUES = [
  { id: "harbor", name: "Harbor Lane Rescue (demo)" },
  { id: "raintree", name: "Rain Tree Shelter (demo)" },
  { id: "eastmarket", name: "East Market Foster Network (demo)" },
] as const;

export type RescueId = (typeof RESCUES)[number]["id"];

export function rescueName(id: string): string | null {
  return RESCUES.find((r) => r.id === id)?.name ?? null;
}

export function breedsFor(type: 1 | 2): Breed[] {
  return BREEDS.filter((b) => b.type === type);
}

export function defaultBreed(type: 1 | 2): number {
  return type === 1 ? 307 : 266;
}
