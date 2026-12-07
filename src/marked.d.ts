// marked.js（marked v18.4.0のESM版をそのまま置いたもの）のうち、docviewが使う分の型。
export const marked: {
  parse(source: string, options?: { async?: false; gfm?: boolean }): string;
};
