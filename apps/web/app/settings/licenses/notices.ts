/**
 * Work by others that Nimbus adapted and shows, with its licence and notice texts. Each has a
 * folder in public/licenses, which the server sends as plain text.
 */
export type Notice = {
  id: string;
  name: string;
  credit: string;
  source: string;
  licence: string;
  notice: string;
};

const texts = (folder: string) => ({
  licence: `/licenses/${folder}/LICENSE`,
  notice: `/licenses/${folder}/NOTICE`,
});

const all: readonly Notice[] = [
  {
    id: "t3-code",
    name: "Color themes and settings layout",
    credit: "Adapted from T3 Code by T3 Tools Inc., MIT licence",
    source: "https://github.com/pingdotgg/t3code",
    ...texts("t3-code"),
  },
  {
    id: "nimbus-logo",
    name: "Nimbus logo",
    credit: "Artwork from nimbusdotstorage/Nimbus, Apache 2.0 licence",
    source: "https://github.com/nimbusdotstorage/Nimbus",
    ...texts("nimbus-logo"),
  },
];

export const Notices = { all } as const;
