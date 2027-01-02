export default function Header({ name, phone }: { name: string; phone: string }) {
  return (
    <header className="wa-bar wa-wrap">
      <strong>{name}</strong>
      <nav>
        <a href={`tel:${phone.replace(/[^\d+]/g, "")}`}>Call us</a>
        <a href="/login">Staff sign in</a>
      </nav>
    </header>
  );
}
