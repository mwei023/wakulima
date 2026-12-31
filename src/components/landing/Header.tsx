import { SHOP } from "./content";

export default function Header() {
  return (
    <header className="wa-bar wa-wrap">
      <strong>{SHOP.name}</strong>
      <nav>
        <a href={`tel:+${SHOP.phone}`}>Call us</a>
        <a href="/login">Staff sign in</a>
      </nav>
    </header>
  );
}
