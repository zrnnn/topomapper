import license from '../../../LICENSE?raw';

export const prerender = true;

export function GET() {
  return new Response(license, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
