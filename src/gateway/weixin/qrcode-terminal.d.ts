declare module 'qrcode-terminal' {
  interface GenerateOptions {
    small?: boolean;
  }
  function generate(text: string, options?: GenerateOptions, cb?: (output: string) => void): void;
  function generate(text: string, cb?: (output: string) => void): void;
  export default { generate };
}
