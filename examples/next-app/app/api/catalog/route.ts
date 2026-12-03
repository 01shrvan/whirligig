export function GET() {
  return Response.json({
    items: [{ id: "fixture-1", price: 1299, currency: "INR" }],
  });
}
