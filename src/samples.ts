import type { ListingInput } from "../shared/scoring";

export type Sample = {
  id: string;
  label: string;
  blurb: string;
  file: string;
  credit: string;
  listing: ListingInput;
};

const base = {
  breed2: 0,
  color3: 0,
  videoAmt: 0,
  photoAmt: 1,
  quantity: 1,
  state: 41326,
  health: 1,
} satisfies Partial<ListingInput>;

export const SAMPLES: Sample[] = [
  {
    id: "labrador",
    label: "Labrador portrait",
    blurb: "A clear dog photo. The model notes scored this Wikimedia file around 45 on the fast model.",
    file: "/samples/labrador.jpg",
    credit: "Elf, retouched by Djmirko and FT2. CC BY-SA 3.0. Wikimedia Commons.",
    listing: {
      ...base,
      name: "Sunny",
      species: 1,
      ageMonths: 24,
      breed1: 141,
      gender: 1,
      color1: 4,
      color2: 0,
      size: 3,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      description:
        "Sunny is a two year old Labrador who loves people and short walks. He is vaccinated, steady indoors, and looking for a home with time for a daily outing.",
    },
  },
  {
    id: "spaniel",
    label: "Spaniel outdoors",
    blurb: "A second dog photo, useful as a retake. The listing is deliberately thin so the what-if panel has something to try.",
    file: "/samples/spaniel.jpg",
    credit: "Lokal Profil. CC BY 2.5. Wikimedia Commons. Resized for this demo.",
    listing: {
      ...base,
      name: "Bryn",
      species: 1,
      ageMonths: 8,
      breed1: 229,
      gender: 2,
      color1: 2,
      color2: 7,
      size: 2,
      fur: 2,
      vaccinated: 3,
      dewormed: 2,
      sterilized: 2,
      fee: 80,
      health: 1,
      description: "Friendly spaniel.",
    },
  },
  {
    id: "cat",
    label: "Tabby cat",
    blurb: "A cat on a wall. Good for checking that the pet gate says cat, not dog.",
    file: "/samples/cat.jpg",
    credit: "Alvesgaspar. CC BY-SA 3.0. Wikimedia Commons. Resized for this demo.",
    listing: {
      ...base,
      name: "Miso",
      species: 2,
      ageMonths: 6,
      breed1: 299,
      gender: 1,
      color1: 2,
      color2: 1,
      size: 1,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 2,
      fee: 0,
      description:
        "Miso is a young tabby who likes a quiet room and a windowsill. He is litter trained and ready to settle with a patient person.",
    },
  },
  {
    id: "eiffel",
    label: "Not a pet",
    blurb: "The Eiffel Tower. The appeal number should come with a clear warning, and the app should not block you.",
    file: "/samples/eiffel.jpg",
    credit: "Benh LIEU SONG. CC BY-SA 3.0. Wikimedia Commons. Resized for this demo.",
    listing: {
      ...base,
      name: "Not a pet",
      species: 1,
      ageMonths: 12,
      breed1: 307,
      gender: 1,
      color1: 6,
      color2: 0,
      size: 2,
      fur: 1,
      vaccinated: 3,
      dewormed: 3,
      sterilized: 3,
      fee: 0,
      description:
        "This is not a pet. It is a photo of the Eiffel Tower, included so the dog-and-cat check can be seen. The appeal score on a non-pet photo does not mean anything.",
    },
  },
];

export const CREDITS = [
  {
    file: "YellowLabradorLooking_new.jpg",
    author: "Elf; retouched by Djmirko and FT2",
    license: "CC BY-SA 3.0",
    url: "https://commons.wikimedia.org/wiki/File:YellowLabradorLooking_new.jpg",
    note: "Recompressed. This is the file cited in the model notes.",
  },
  {
    file: "Welsh_Springer_Spaniel.jpg",
    author: "Lokal Profil",
    license: "CC BY 2.5",
    url: "https://commons.wikimedia.org/wiki/File:Welsh_Springer_Spaniel.jpg",
    note: "Resized.",
  },
  {
    file: "Cat_November_2010-1a.jpg",
    author: "Alvesgaspar",
    license: "CC BY-SA 3.0",
    url: "https://commons.wikimedia.org/wiki/File:Cat_November_2010-1a.jpg",
    note: "Resized.",
  },
  {
    file: "Tour_Eiffel_Wikimedia_Commons.jpg",
    author: "Benh LIEU SONG",
    license: "CC BY-SA 3.0",
    url: "https://commons.wikimedia.org/wiki/File:Tour_Eiffel_Wikimedia_Commons.jpg",
    note: "Resized. The tower is an old structure; the photograph is under this license.",
  },
  {
    file: "Keeshond_Siberian_Husky_crossbreed_puppy.jpg",
    author: "Richard Bartz, Munich aka Makro Freak",
    license: "CC BY-SA 2.5",
    url: "https://commons.wikimedia.org/wiki/File:Keeshond_Siberian_Husky_crossbreed_puppy.jpg",
    note: "Resized for demo waiting pet listing (Pip).",
  },
  {
    file: "Six_weeks_old_cat_(aka).jpg",
    author: "André Karwath aka Aka",
    license: "CC BY-SA 2.5",
    url: "https://commons.wikimedia.org/wiki/File:Six_weeks_old_cat_(aka).jpg",
    note: "Resized for demo waiting pet listing (Clove).",
  },
  {
    file: "Calico_cat,_-_Assisi,_Italy.jpg",
    author: "Terragio67",
    license: "CC BY-SA 4.0",
    url: "https://commons.wikimedia.org/wiki/File:Calico_cat,_-_Assisi,_Italy.jpg",
    note: "Resized for demo waiting pet listing (Marigold).",
  },
  {
    file: "Tabby_cat_with_blue_eyes-3336579.jpg",
    author: "AdinaVoicu",
    license: "CC0",
    url: "https://commons.wikimedia.org/wiki/File:Tabby_cat_with_blue_eyes-3336579.jpg",
    note: "Resized for demo waiting pet listing (Iris).",
  },
  {
    file: "Young_mixed-breed_dog_(aka).jpg",
    author: "André Karwath aka Aka",
    license: "CC BY-SA 2.5",
    url: "https://commons.wikimedia.org/wiki/File:Young_mixed-breed_dog_(aka).jpg",
    note: "Resized for demo waiting pet listing (Bobby).",
  },
  {
    file: "Golden_Retriever_medium-to-light-coat.jpg",
    author: "Morphdog",
    license: "CC BY-SA 4.0",
    url: "https://commons.wikimedia.org/wiki/File:Golden_Retriever_medium-to-light-coat.jpg",
    note: "Resized for demo waiting pet listing (Bruno).",
  },
  {
    file: "Mixed_breed_dog.jpg",
    author: "Olga Ernst",
    license: "CC BY-SA 4.0",
    url: "https://commons.wikimedia.org/wiki/File:Mixed_breed_dog.jpg",
    note: "Resized for demo waiting pet listing (Tessa).",
  },
  {
    file: "Orange_tabby_cat_sitting_on_fallen_leaves-Hisashi-01A.jpg",
    author: "Hisashi from Japan; derivative work by Caspian blue",
    license: "CC BY-SA 2.0",
    url: "https://commons.wikimedia.org/wiki/File:Orange_tabby_cat_sitting_on_fallen_leaves-Hisashi-01A.jpg",
    note: "Resized for demo waiting pet listing (Nori).",
  },
];
