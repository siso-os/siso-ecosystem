export default function Page({ title = 'Home', links = [] }: { title?: string; links?: string[] }) {
  return (
    <>
      <h1>{title}</h1>
      {links.length > 0 && <nav>{links.map((link) => <a key={link} href={link}>{link}</a>)}</nav>}
    </>
  );
}
export const FIXTURE_ENTRYPOINT = { fn: Page, params: [{}], sequentialRenders: [{}, { title: 'Docs' }, { title: 'Docs', links: ['/a', '/b'] }] };
