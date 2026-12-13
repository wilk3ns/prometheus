import wordmark from '@prometheus/ui-tokens/logos/prometheus-wordmark-light.svg';
import { Link, Outlet } from '@tanstack/react-router';
import styles from './shell.module.css';

export function Shell() {
  return (
    <>
      <header class={styles.header}>
        <Link to="/" class={styles.wordmark}>
          <img src={wordmark} alt="Prometheus" width={112} height={24} />
        </Link>
      </header>
      <Outlet />
    </>
  );
}
